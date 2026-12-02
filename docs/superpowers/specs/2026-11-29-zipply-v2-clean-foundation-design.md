# Zipply V2 Clean Foundation & Router Settings Design

**Goal:** Remove legacy tools, plugins, MCP, skills, dead React remnants, and obsolete tests; decouple `src/main/agent/core/` onto a clean empty-toolkit baseline for writing V2 tools one-by-one; add real multi-router and 4-role model configuration in Settings; and wire real chat title generation via the configured light/fast model with local demo fallback.

## 1. Architecture Overview

1. **Clean Kernel (`src/main/agent/core/`) + Services (`src/main/services/`):**
   - Preserve `AgentRunner`, `ToolExecutor`, `SystemPromptPipeline`, `PromptProviders`, `ContextCompactor`, `Blackboard`, `RunJournal`, `VerificationEvidence`, `CommandPolicy`, `OutputTruncator`, `AttachmentResolver`, and `ChatService` (`completionsProtocol`, `responsesProtocol`, `messageSanitizer`).
   - Move `ToolBase` into `src/main/agent/core/ToolBase.ts` with declarative capability hooks (`getCapabilities`, `getTargetPaths`, `getCommandSpec`) and remove `_legacyTools` plus hardcoded tool name dependencies (`tools/pathUtils`, `tools/projectWalk`, `tools/ApplyPatchTool`, `UncensoredModeClassifier`).
   - Move `pathUtils.ts` (`writeFileAtomic`, path inspection) into `src/main/services/pathUtils.ts` so `SessionBaselineDriver` and `core/` remain self-contained without `agent/tools/`.
   - Start `AgentRegistry` / `runAgent` in `src/main/agent/index.ts` with zero tools registered so future tools can be crafted and plugged in one by one cleanly.

2. **Full Legacy Cleanup:**
   - Remove `src/main/agent/tools/`, `src/main/agent/plugins/`, `src/main/agent/mcp/`, `src/main/agent/skills/`, `src/main/agent/agents/TestAgent.ts`, `src/main/agent/cli.ts`, `McpIpcHandler.ts`, `ExtensionsIpcHandler.ts`, `CommandExplanation.ts`, `UncensoredModeClassifier.ts`, `SubagentManager.ts`, `WorktreeManager.ts`.
   - Remove dead React UI leftovers in `src/renderer/src/hooks/` and unused legacy services in `src/renderer/src/services/`, plus obsolete `src/shared/` extension modules (`plugins/catalog.ts`, `extensions.ts`, `extensionCatalog.ts`, `toolPresentation.ts`, `activity.ts`, `subagents.ts`).
   - Remove obsolete unit/e2e tests referencing deleted tools/plugins/MCP/skills while updating active tests cleanly.

3. **Router & 4 Model Roles (`RouterSettings` / `OpenRouterSettings`):**
   - Extend `src/shared/provider.ts` and `src/main/services/OpenRouterSettings.ts` (preserving `OpenRouterSettings` compatibility + adding `RouterSettings` alias):
     - `router`: `'openrouter'` | `'custom'`
     - `baseUrl`: OpenRouter default (`https://openrouter.ai/api/v1`) or custom OpenAI-compatible URL
     - `apiMode`: `'chat_completions'` | `'responses'`
     - `apiKey`: encrypted in `SecretStore` (retained if omitted/blank on updates)
     - 4 model slots with defaults from Zipply's catalog/models (`zipply-1-pro`, `zipply-1-lite`, `zipply-1-lite`, `text-embedding-3-small`) and free manual entry:
       - `model` (основная текстовая)
       - `fastModel` (дешёвая / лайт текстовая)
       - `classifierModel` (классификатор)
       - `embeddingModel` (векторизация)
   - Extend `ChatConfig` with `embeddingModel?: string` and add `ChatService.embed(...)` for future retrieval tools.

4. **Minimal-Stub Settings UI & Real Chat Title Generation:**
   - Update `#settings-dialog` to remove fake placeholders and expose real working tabs:
     - **Основные:** Profile card, real Appearance (`Масштаб`, `Авто`, `Цвет акцента`), real toggle `Автоматическое название чатов` persisted in `settingsService`.
     - **Роутер и модели:** Router preset (`OpenRouter` / `Свой роутер`), `Base URL`, `API-ключ`, API mode, 4 model inputs with `<datalist>` suggestions, Save button backed by `window.api.provider.save` (with local fallback note outside Electron).
     - **Агент и терминал:** Real persistent `systemPrompt`, `accessMode`, and `terminalShell`.
     - **Система и данные:** Live storage size, real reset of settings to defaults, app version, and real update check via `window.api.updates.check`.
   - Update `agent:generateTitle` in `AgentIpcHandler.ts` to use `providerConfig.fastModel || providerConfig.model` directly from `RouterSettings`.
   - Update `chat-sessions.ts` (`schedulePermanentTitle`) to call `window.api?.agent?.generateTitle` when auto-title is enabled and a router key is configured, smoothly rolling `'Новый чат'` via `rollText` once settled (keeping the 2s demo fallback cleanly for browser/headless mode and tests).
