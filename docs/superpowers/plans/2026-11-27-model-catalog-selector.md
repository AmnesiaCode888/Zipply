# Model Catalog & Morphing Selector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Synchronize regular (censored) models from `GET /api/code/models` alongside uncensored Zipply models, validate per-model `reasoning_levels` end-to-end, and build a compact morphing `ModePopover` separated by censorship and company with company icons.

**Architecture:** `src/shared/models.ts` provides the shared catalog schema, company grouping, censorship flags, context-length lookup, and safe `reasoning_levels` resolution. `ModelCatalogService` in Electron main fetches and caches `/api/code/models` via `AuthService.authorizedFetch` for 5 minutes and exposes it via IPC (`models:get`, `models:refresh`, `models:updated`). The renderer consumes this snapshot via `useModelCatalog` and renders a morphing `ModePopover` (Zipply uncensored view ↔ company-tabbed censored view with SVG company icons and dynamic reasoning slider).

**Tech Stack:** Electron, TypeScript, React 18, Tailwind CSS, Node `node:test` + `esbuild` test harness.

**Spec:** `docs/superpowers/specs/2026-11-27-model-catalog-selector-design.md`

## Global Constraints

- Follow `AGENTS.md` Apple Minimalist Design strictly: no shadows (`shadow-none`), no sharp white borders or focus-border flashes, continuous rounded corners (`rounded-full`, `rounded-[18px]`, `rounded-[23px]`).
- Never send an unsupported `reasoning_effort` (or any `reasoning_effort` when `reasoning_levels` is empty) to `/api/code/chat/completions`, as `CodeChatEndpoints.cs` returns `400 Bad Request`.
- Keep existing uncommitted repository changes intact; never reset, stash, commit, or touch unrelated files.
- Keep Zipply uncensored models locally available even when offline, unauthenticated, or when `/api/code/models` returns `503`.

---

### Task 1: Shared Model Catalog Types, Company Mapping & Reasoning Resolution

**Files:**
- Modify: `src/shared/models.ts`
- Test: `tests/model-catalog-shared.test.cjs`

**Interfaces:**
- Produces in `src/shared/models.ts`:
  - `ModelCensorship = 'uncensored' | 'censored'`
  - `ModelCompanyId = 'zipply' | 'openai' | 'anthropic' | 'google' | 'moonshot' | 'zai' | 'other'`
  - `CatalogModelOption`, `ModelCompanyGroup`, `ModelCatalogSnapshot`
  - `DEFAULT_ZIPPLY_MODEL_ID`, `ZIPPLY_FALLBACK_MODELS`, `COMPANY_ORDER`, `COMPANY_LABELS`
  - `normalizeOAuthModelsCatalog(rawList: unknown): CatalogModelOption[]`
  - `groupCensoredModelsByCompany(models: readonly CatalogModelOption[]): ModelCompanyGroup[]`
  - `resolveCatalogModel(models: readonly CatalogModelOption[], modelId?: string): CatalogModelOption`
  - `resolveSupportedReasoningEffort(model: Pick<CatalogModelOption, 'reasoningLevels' | 'defaultReasoningEffort'>, preferred?: string | null): string | null`
  - `getModelContextLength(model?: string, explicitOverride?: number): number`

- [ ] **Step 1: Write the failing test (`tests/model-catalog-shared.test.cjs`)**
  Test normalization of `/api/code/models` items, mapping of all 11 Venice models into `openai` / `anthropic` / `google` / `moonshot` / `zai`, separation of `uncensored` vs `censored`, preservation of Zipply fallback models when API omits or fails, `resolveSupportedReasoningEffort` (including empty `reasoningLevels` returning `null`, `medium`/`xhigh` support, and fallback), and `getModelContextLength` for `gemini-4-neon`, `openai-gpt-62-astra`, `claude-sonnet-5-5`, `kimi-k3-1-pro`, `z-ai-glm-5-3`.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test tests/model-catalog-shared.test.cjs`

- [ ] **Step 3: Implement `src/shared/models.ts`**
  Keep existing `DEFAULT_MODEL_CONTEXT_LENGTH`, `MODEL_CONTEXT_LENGTHS`, and `getModelContextLength` exports backward compatible while adding the catalog types and helpers.

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test tests/model-catalog-shared.test.cjs`

---

### Task 2: Main-Process `ModelCatalogService`, IPC & Protocol Safety

**Files:**
- Create: `src/main/services/ModelCatalogService.ts`
- Create: `src/main/ipc/ModelsIpcHandler.ts`
- Modify: `src/main/index.ts`
- Modify: `src/main/ipc/AgentIpcHandler.ts`
- Modify: `src/main/agent/services/chat/completionsProtocol.ts`
- Modify: `src/preload/index.ts`
- Modify: `src/preload/index.d.ts`
- Test: `tests/model-catalog-service.test.cjs`

**Interfaces:**
- Consumes `AuthService.authorizedFetch` & `AuthService.getState` / `'stateChanged'`.
- Produces `ModelCatalogService`:
  - `getSnapshot(forceRefresh?: boolean): Promise<ModelCatalogSnapshot>`
  - `refresh(): Promise<ModelCatalogSnapshot>`
  - `resolveReasoningEffort(modelId?: string, requestedEffort?: string | null): string | undefined`
  - Emits `'updated'` with `ModelCatalogSnapshot`.
- IPC channels: `models:get`, `models:refresh`, event `models:updated`.
- `window.api.models`: `{ get, refresh, onUpdated }`.

- [ ] **Step 1: Write failing tests in `tests/model-catalog-service.test.cjs`**
  Test:
  1. Returns fallback Zipply catalog with status `'anonymous'` when unauthenticated without calling fetch.
  2. Fetches `/api/code/models`, parses dynamic company models + Zipply models, caches for 5 minutes (second call within TTL does not re-fetch; `refresh()` forces fetch; concurrent `refresh()` shares one request).
  3. On `503` with existing cache, preserves stale company models (`stale: true`, non-blocking error); on cold `503`, returns Zipply fallback models + error message.
  4. On `AuthService` logout state transition, clears cached dynamic models and emits `'updated'`.
  5. `completionsProtocol.buildCompletionsBody` omits `reasoning_effort` when `reasoningEffort` is `undefined` or `'default'`, and passes `'medium'` / `'xhigh'` when set.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test tests/model-catalog-service.test.cjs`

- [ ] **Step 3: Implement `ModelCatalogService.ts`, `ModelsIpcHandler.ts`, wire in `src/main/index.ts`, `AgentIpcHandler.ts`, `preload/index.ts`, `preload/index.d.ts`**
  Ensure `AgentIpcHandler` normalizes `runSettings.reasoningEffort` using `this.models?.resolveReasoningEffort(runSettings.model, runSettings.reasoningEffort)` so stale settings never trigger backend `400`. Also update `completionsProtocol.ts` if needed (ensure `config.reasoningEffort` falsy/default omits `reasoning_effort`).

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test tests/model-catalog-service.test.cjs`

---

### Task 3: Settings Persistence, Per-Model Reasoning Effort & `useModelCatalog` Hook

**Files:**
- Modify: `src/renderer/src/services/settingsService.ts`
- Create: `src/renderer/src/hooks/useModelCatalog.ts`
- Modify: `src/renderer/src/components/chat-input/ChatInput.tsx`
- Modify: `src/renderer/src/components/chat-input/ChatActionRow.tsx`
- Modify: `tests/model-selector.test.cjs`

**Interfaces:**
- `AppSettings` adds `modelReasoningEfforts?: Record<string, string>` (optional, backward-compatible).
- `ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | string`.
- `toChatConfig(settings, mode?, workspacePath?, activeModel?: CatalogModelOption)` resolves supported `reasoningEffort` (`undefined` when model has `reasoningLevels: []`).
- `useModelCatalog()` returns `{ snapshot, models, companyGroups, loading, refresh }` and subscribes to `window.api?.models?.onUpdated`.

- [ ] **Step 1: Update `tests/model-selector.test.cjs` with failing test for per-model reasoning effort & `toChatConfig` empty `reasoningLevels`**

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test tests/model-selector.test.cjs`

- [ ] **Step 3: Implement `settingsService.ts`, `useModelCatalog.ts`, and wire `ChatInput.tsx` / `ChatActionRow.tsx`**
  Pass `catalogModels` / `onRefreshModels` / `catalogLoading` / `catalogError` cleanly into `ModeSelector`, and preserve per-model reasoning preference in `settingsService`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test tests/model-selector.test.cjs`

---

### Task 4: Company Icons & Morphing `ModeSelector` UI

**Files:**
- Create: `src/renderer/src/components/mode-selector/ModelCompanyIcon.tsx`
- Modify: `src/renderer/src/components/mode-selector/types.ts`
- Modify: `src/renderer/src/components/mode-selector/constants.ts`
- Modify: `src/renderer/src/components/mode-selector/useModeSlider.ts`
- Modify: `src/renderer/src/components/mode-selector/ModeSliderTrack.tsx`
- Modify: `src/renderer/src/components/mode-selector/ModeTriggerButton.tsx`
- Modify: `src/renderer/src/components/mode-selector/ModePopover.tsx`
- Modify: `src/renderer/src/components/mode-selector/ModeSelector.tsx`
- Modify: `src/renderer/src/components/mode-selector/index.ts`
- Modify: `tests/model-selector.test.cjs`

**Interfaces:**
- `ModelCompanyIcon` renders clean monochrome SVG logos (`zipply`, `openai`, `anthropic`, `google`, `moonshot`, `zai`, `other`) with `aria-hidden="true"`.
- `ModeSelector` accepts optional `models?: readonly CatalogModelOption[]`, `catalogStatus?`, `catalogError?`, `catalogLoading?`, `onRefreshCatalog?: () => void`, plus backward-compatible `model`, `reasoningEffort`, `onModelChange`, `onReasoningEffortChange`, `uncensoredMode`.
- `ModePopover` renders:
  - View `'zipply'`: dynamic reasoning slider + «Без цензуры» badge + Zipply models with Zipply icon + bottom morph button «Обычные модели · С цензурой ›» with mini company icons.
  - View `'companies'`: top bar with «‹ Zipply · Без цензуры» back button, «С цензурой» badge, and refresh button; dynamic reasoning slider (or non-configurable notice); horizontal company tabs with icons; 1–3 models of the active company with icons; empty/error/auth states.
  - Opening popover initializes view based on active model (`'zipply'` if uncensored Zipply model, `'companies'` + active model's company if censored model).

- [ ] **Step 1: Add failing UI rendering tests in `tests/model-selector.test.cjs`**
  Test:
  1. Default Zipply view renders `Без цензуры`, Zipply models, icon SVG, and morph button to `Обычные модели` / `С цензурой`.
  2. When active model is a censored company model (e.g. `claude-sonnet-5-5` or `z-ai-glm-5-3`), `ModeSelector` renders the company view with `С цензурой`, back button to `Zipply`, company tabs (`OpenAI`, `Anthropic`, `Google`, `Moonshot`, `Z.ai`), company SVG icons, and trigger button showing company icon + short name.
  3. Dynamic reasoning levels: renders custom steps (`low`, `medium`, `high`, `xhigh`) when present, and hides slider / omits `· effort` on trigger when `reasoningLevels` is empty (`[]`).

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test tests/model-selector.test.cjs`

- [ ] **Step 3: Implement `ModelCompanyIcon.tsx` and update `mode-selector/*` components**
  Follow `AGENTS.md` strictly (no shadows, no white focus/card borders, smooth morphing crossfade/slide transitions, accessible `aria-label` and keyboard navigation).

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test tests/model-selector.test.cjs`

---

### Task 5: Full Verification

- [ ] **Step 1: Run `npm run typecheck`**
- [ ] **Step 2: Run full unit test suite `npm test`**
- [ ] **Step 3: Run `npm run build` and check `tests/e2e` or inspect built bundle**
