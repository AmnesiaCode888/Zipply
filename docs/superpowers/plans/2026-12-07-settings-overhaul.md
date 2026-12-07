# Settings Overhaul Implementation Plan

> **For agentic workers:** Execute task-by-task using TDD where applicable and verify `npm run typecheck`, unit tests (`node --test`), `npm run build`, and relevant E2E checks before finishing.

**Goal:** Overhaul Zipply's Settings UI and supporting main/preload/shared logic across Account, General & Themes, Provider & Models (Option A), Voice (TTS disabled stub + GigaAM v4 default & first-run STT onboarding), and System (per-project vector index removal + accurate dynamic app version).

**Architecture:**
- Shared contracts (`src/shared/provider.ts`, `src/shared/models.ts`) carry `customApi` snapshot fields and `gigaam-v4` as the default `voiceModel`.
- Main process (`ProviderSettings.ts`, `LocalSttService.ts`, `CodeContextService.ts`, `CodeContextIpcHandler.ts`, `main/index.ts`, `electron.vite.config.ts`) supports single-DB vector deletion, guest model import while signed in, `gigaam-v4` fallback, and build-time `__APP_VERSION__`.
- Renderer (`index.html`, `settings-view.ts`, `settings-controls.ts`, `settings-search.ts`, `settings/sections/*`, `voice/stt-onboarding.ts`, `settings-view.css`) implements the cardless Account header + bottom action footer, new Themes section, Provider mode switcher + pure `.zipply-select` model selectors, disabled Voice TTS placeholder + first-run STT modal, and per-workspace vector index list + accurate About version display.

**Tech Stack:** Electron 33, TypeScript, electron-vite, Vanilla DOM + CSS, Node `--test`, Playwright Core.

**Spec:** `docs/superpowers/specs/2026-12-07-settings-overhaul-design.md`

---

### Task 1: Main, Preload, and Shared Contracts (Provider, CodeContext, STT Default, Version)

**Files:**
- Modify: `electron.vite.config.ts`
- Modify: `src/renderer/src/env.d.ts`
- Modify: `src/shared/models.ts`
- Modify: `src/shared/provider.ts`
- Modify: `src/main/services/ProviderSettings.ts`
- Modify: `src/main/services/LocalSttService.ts`
- Modify: `src/main/services/context/CodeContextService.ts`
- Modify: `src/main/ipc/CodeContextIpcHandler.ts`
- Modify: `src/main/agent/services/ChatService.ts`
- Modify: `src/main/index.ts`
- Modify: `src/preload/index.ts`
- Modify: `src/preload/index.d.ts`
- Modify: `src/renderer/src/services/settingsService.ts`
- Tests: `tests/provider-settings.test.cjs`, `tests/shared-auth-contracts.test.cjs`, `tests/wakeword.test.cjs`, `tests/code-context-vectorization.test.cjs`

**Deliverable:** All backend/shared contracts updated and unit-tested (`provider-settings`, `shared-auth-contracts`, `wakeword`, `code-context-*`).

### Task 2: Markup & CSS Overhaul (`index.html`, `settings-view.css`, `appearance-picker.ts`, `settings-controls.ts`, `settings-search.ts`, `settings-view.ts`)

**Files:**
- Modify: `src/renderer/index.html`
- Modify: `src/renderer/src/assets/settings-view.css`
- Modify: `src/renderer/src/settings/settings-controls.ts`
- Modify: `src/renderer/src/settings/settings-search.ts`
- Modify: `src/renderer/src/settings-view.ts`
- Modify: `src/renderer/src/appearance-picker.ts`

**Deliverable:** Cardless Account top profile + bottom action bar, new «Темы» tab & stub + «Оформление» moved to «Темы», «Провайдер и модели» switcher + `.zipply-select` model selectors (with custom-API manual fallback), disabled Voice TTS card, per-project vector list container & version label in «Система», enhanced `bindCustomSelect` & `bindSettingsSearch`.

### Task 3: Settings Section Controllers (`providers-models.ts`, `system-data.ts`, `account.ts`)

**Files:**
- Modify: `src/renderer/src/settings/sections/providers-models.ts`
- Modify: `src/renderer/src/settings/sections/system-data.ts`
- Modify: `src/renderer/src/settings/sections/account.ts`

**Deliverable:** Full wiring for switching between Zipply Account & Custom API, pure select model binding (with manual fallback only in Custom API), auto-saving local STT selection & removing clickable Fish Audio controls, per-workspace vector index delete with 2-click confirm, and dynamic `Zipply <version>` + update status display.

### Task 4: First-Run Local STT Onboarding Dialog (`stt-onboarding.ts` + `composer.ts` / `index.html`)

**Files:**
- Create: `src/renderer/src/voice/stt-onboarding.ts`
- Modify: `src/renderer/src/assets/settings-view.css` (or `voice-workspace.css` / `sidebar.css`)
- Modify: `src/renderer/src/composer.ts` (or `index.html` script entry)

**Deliverable:** First-run STT selection modal appearing after auth-gate unlocks when no STT model is installed, pre-selecting `GigaAM v4 (Рекомендуется)`, triggering download + live progress + background continuation.

### Task 5: Update E2E & Unit Tests, Documentation (`DESIGN.md`), and Full Verification

**Files:**
- Modify: `DESIGN.md`
- Modify: `tests/e2e/demo-renderer.test.cjs`
- Modify: `tests/e2e/electron-oauth-guest.test.cjs`
- Create/Update: unit tests for STT onboarding, settings search, system vector item deletion, and version display.

**Deliverable:** Clean `npm run typecheck`, passing targeted unit tests, clean `npm run build`, passing `demo-renderer` & `electron-oauth-guest` E2E tests.
