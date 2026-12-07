# Settings Overhaul Design

**Date:** 2026-12-07
**Status:** Approved to implement (user selected Option A for Providers & Models and requested autonomous execution)

## Scope

Complete overhaul of Zipply settings across 6 areas while preserving existing Agent and Terminal settings and adhering to `DESIGN.md` (surfaces `#101010` / `#171717` / `#202020`, `0.4px` micro-outlines, directional `clip-path` transitions, `prefers-reduced-motion` support).

### 1. Account (`#settings-panel-account`)
- **Cardless Top Profile Header:** Remove the `.settings-card` wrapper around avatar/profile. Place a centered, borderless header block directly on the window canvas:
  - Top: circular avatar (`72px × 72px`, `#settings-account-avatar`)
  - Below avatar: display name (`#settings-account-name`), handle/meta (`#settings-account-meta`: `@username`, email, or `Гостевой режим • свой API`), and compact mode pill (`#settings-account-mode-badge`).
- **Middle Cards:** Keep `#settings-account-telegram-alert` (when needed), `#settings-account-limits-card`, and `#settings-account-activity-card`.
- **Bottom Actions Footer:** Move all action buttons (`#settings-account-signin`, `#settings-account-web`, `#settings-account-refresh`, `#settings-account-switch-guest`, `#settings-account-signout`) to the very bottom of `#settings-panel-account` inside `#settings-account-footer`.
- **Search Integration:** Update `settings-search.ts` to match `[data-search-block]` in addition to `.settings-card`, so cardless Account header/footer blocks remain searchable.

### 2. General & Themes (`#settings-panel-general`, `#settings-panel-themes`)
- Add a new navigation tab **«Темы»** (`#settings-tab-themes`, `data-panel="themes"`, `.icon-palette`) in `#sidebar-settings-nav` right after «Основные», and register `themes: { title: 'Темы' }` in `PANEL_META`.
- **«Основные» (`#settings-panel-general`):** Keep only behavioral/background settings (`Диалоги` and `Фоновая работа и трей`).
- **«Темы» (`#settings-panel-themes`):**
  - Top card **«Темы оформления»**: placeholder (`Скоро`) showing non-interactive preview cards for future themes (`Тёмная Zipply`, `Светлая`, `Контрастная`).
  - Second card **«Оформление»** (`#appearance-picker`): move interface scale (`80%–125%` / `Авто`) and accent color swatches/custom picker here without breaking `appearance-picker.ts`.

### 3. Provider & Models (`#settings-panel-providers`) — Option A
- **Direct Provider Switcher:** Add a segmented radiogroup (`aria-label="Провайдер"`) at the top of `#settings-panel-providers` with `Аккаунт Zipply` (`zipply`) and `Свой API` (`guest`).
  - Clicking `Свой API` immediately reveals `#settings-guest-connection-card` (`Base URL`, `Формат API`, `API-ключ`, `Импортировать модели`) and `#settings-tavily-card`, and populates model dropdowns with custom API models.
  - Clicking `Аккаунт Zipply` shows `#settings-provider-zipply-info` (either active status + `Обновить модели` when authenticated, or an inline `Войти через Zipply` prompt when signed out) and `#settings-models-reset`.
- **No Free-Text Comboboxes — Pure Selects (`.zipply-select`):**
  - Replace the 4 `.zipply-combobox` inputs with `.zipply-select` dropdowns (`#settings-model-main-select`, `#settings-model-fast-select`, `#settings-model-classifier-select`, `#settings-model-embedding-select`).
  - Enhance `bindCustomSelect` in `settings-controls.ts` to support `badge` (e.g., `Cybersec`), `title`, and `disabled` (`locked`) options.
  - In **Zipply mode**, users strictly select from the available Zipply catalog models.
  - In **Custom API (`Свой API`) mode**, users select from models imported via `/models` (or fallback presets). If the custom server doesn't expose `/models` or the user wants a custom ID not listed, choosing `"Указать ID вручную…"` reveals a compact fallback text input for that role.
- **Main/IPC Support:**
  - Add `customApi` snapshot fields onto `ProviderStatus` in `src/shared/provider.ts` and `ProviderSettings.ts` so switching to the `Свой API` tab while authenticated in Zipply immediately preserves/loads previously configured custom Base URL, API mode, key presence, and imported `guestModels`.
  - Update `provider:importModels` in `src/main/index.ts` so passing `baseUrl` or `mode: 'guest'` always runs `provider.importGuestModels(...)` even while `authMode === 'zipply'`.

### 4. Voice (`#settings-panel-voice`) & First-Run STT Onboarding
- **TTS («Озвучка ответов») Disabled Placeholder:** Remove clickable Fish Audio controls from `#settings-panel-voice` and replace with a non-clickable `Скоро` placeholder card (`inert` / `aria-disabled="true"` / `pointer-events: none`), noting that answer voice-over will appear in future updates. Keep backend `ProviderSettings` storage fields backwards-compatible.
- **Default Recommended STT Model (`gigaam-v4`):**
  - Set `DEFAULT_GUEST_MODELS.voiceModel = 'gigaam-v4'` (`src/shared/models.ts`) and `DEFAULT_LOCAL_STT_MODEL = 'gigaam-v4-e2e-rnnt'` (`src/main/services/LocalSttService.ts`).
  - Auto-save selected local STT model immediately in `Голос` when clicking an installed model (`saveVoiceModel`), while preserving `#settings-router-save` compatibility.
- **First-Run STT Model Selection Dialog (`src/renderer/src/voice/stt-onboarding.ts`):**
  - On first launch in Electron (once `#auth-gate` is unlocked, when no local STT model is installed yet and onboarding hasn't completed; suppressed under `ZIPPLY_E2E_ROOT` unless `ZIPPLY_ENABLE_STT_ONBOARDING=1`), present `#stt-onboarding-dialog`.
  - Lists primary local STT models with **`GigaAM v4` («Рекомендуется»)** pre-selected by default.
  - Primary CTA downloads the selected model immediately via `window.api.voice.downloadSttModel`, saves `saveVoiceModel`, shows live download progress (`onSttDownloadProgress`), and supports continuing in background once started, plus a `"Позже"` option.

### 5. Agent & Terminal (`#settings-panel-agent`, `#settings-panel-terminal`)
- Untouched per user instruction.

### 6. System (`#settings-panel-data`)
- **Per-Project Vector Index Management:**
  - Keep `#settings-vector-clear` («Очистить всё» / confirm «Подтвердить очистку») to clear all vector indexes.
  - Render `#settings-vector-list` listing every workspace from `getStorageStats().workspaces` with project name, path/filename, chunk/vector counts, byte size, and an individual two-click confirm remove button (`Удалить` -> `Удалить?`) calling `clearCache(workspacePath, dbFileName)`.
  - Extend `CodeContextService.clearCache(workspacePath?: string, dbFileName?: string)` and `CodeContextIpcHandler` so orphaned `.db` entries without `workspacePath` can also be deleted individually and safely (strict filename validation inside `context-index`).
- **About / Current Version (`О приложении`):**
  - Expose `__APP_VERSION__` in `electron.vite.config.ts` from `package.json` (`0.2.0-beta.1`), declare it in `env.d.ts`, and remove hardcoded `'0.1.0'` strings from `index.html`, `system-data.ts`, and `ChatService.ts`.
  - Dynamically render `#settings-app-version` (`Zipply <version>`) and `#settings-app-version-status` (`Актуальная версия` / `Доступна версия <latest>` / `Проверка обновлений…`) from `window.api.updates.getState()` and `onStateChanged` with `__APP_VERSION__` fallback.
