# Zipply V2 Clean Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove legacy tools/plugins/MCP/skills/dead UI code, isolate a clean empty-toolkit agent engine, add real Router + 4-model settings, minimize settings stubs, and generate real chat titles with the configured fast/light model.

**Architecture:** Extract shared file/path utilities into `src/main/services/pathUtils.ts`, move a clean `ToolBase` into `src/main/agent/core/ToolBase.ts`, decouple `AgentRunner`/`ToolExecutor`/`VerificationEvidence` from deleted tool modules, extend `OpenRouterSettings` (`RouterSettings`) + `ChatService` (`embed`) + `AgentIpcHandler` (`fastModel` for `agent:generateTitle`), and update `#settings-dialog` + `chat-sessions.ts`.

**Tech Stack:** Electron 33, TypeScript, Vite, Node test runner (`node --test`), Playwright Core.

**Spec:** `docs/superpowers/specs/2026-11-29-zipply-v2-clean-foundation-design.md`

---

### Task 1: Relocate shared utilities and decouple core from deleted modules
- Move `pathUtils.ts` helpers to `src/main/services/pathUtils.ts`.
- Create clean capability-oriented `src/main/agent/core/ToolBase.ts` (`getCapabilities`, `getTargetPaths`, `getCommandSpec`).
- Update `SessionBaselineDriver.ts`, `AgentBase.ts`, `ProjectRulesLoader.ts`, `ToolPathExtractor.ts`, `ToolExecutor.ts`, `VerificationEvidence.ts`, `PromptProviders.ts`, and `AgentRunner.ts` so zero files import `tools/`, `plugins/`, `mcp/`, `skills/`, or `UncensoredModeClassifier`.

### Task 2: Delete legacy backend tools/plugins/MCP/skills and dead UI/shared files
- Remove `src/main/agent/tools/`, `src/main/agent/plugins/`, `src/main/agent/mcp/`, `src/main/agent/skills/`, `src/main/agent/cli.ts`, `src/main/agent/agents/TestAgent.ts`, `McpIpcHandler.ts`, `ExtensionsIpcHandler.ts`, `CommandExplanation.ts`, `UncensoredModeClassifier.ts`, `SubagentManager.ts`, `WorktreeManager.ts`.
- Remove dead renderer hooks/services (`src/renderer/src/hooks/`, unused `src/renderer/src/services/*`) and obsolete `src/shared/` extension files (`plugins/`, `extensions.ts`, `extensionCatalog.ts`, `toolPresentation.ts`, `activity.ts`, `subagents.ts`).
- Update `src/main/index.ts`, `src/main/ipc/WorkspaceIpcHandler.ts`, `src/main/ipc/agentIpcTypes.ts`, `src/main/ipc/AgentInteractionBroker.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`, `package.json` (`build:cli`/`agent:eval` cleanup), `src/main/agent/index.ts` (clean empty-tool `runAgent`).

### Task 3: Extend RouterSettings, ChatConfig/ChatService, and fast-model title IPC
- Update `src/shared/provider.ts` (`RouterKind`, `ApiMode`, `ProviderStatus`, `ProviderSettingsInput` with `router`, `baseUrl`, `apiMode`, `model`, `fastModel`, `classifierModel`, `embeddingModel`, optional `apiKey`) and `src/shared/models.ts` (`DEFAULT_ROUTER_MODELS`).
- Update `src/main/services/OpenRouterSettings.ts` (`RouterSettings` alias exported alongside `OpenRouterSettings`) preserving backwards compatibility for `{ model, apiKey }` while supporting custom routers and 4 model slots.
- Add `embeddingModel?: string` to `ChatConfig` and `ChatService.embed(...)` in `src/main/agent/services/ChatService.ts`.
- Update `AgentIpcHandler.ts` (`agent:generateTitle` uses `fastModel || model`; keep clean chat/cancel/steer/approval/journal IPC without MCP/plugins/subagents baggage; `runSettings` keeps `fastModel`, `classifierModel`, `embeddingModel` cleanly on config).

### Task 4: Wire real Settings UI (Router + 4 models, minimal stubs) & real light-model chat titles
- Extend `src/renderer/src/services/settingsService.ts` to store `autoTitle`, `systemPrompt`, `accessMode`, `terminalShell`, and router local metadata fallback if outside Electron.
- Update `#settings-dialog` in `src/renderer/index.html`, `settings-dialog.css`, `settings-dialog.ts`:
  - Replace stub-heavy tabs with 4 clean functional tabs: `Основные`, `Роутер и модели`, `Агент и терминал`, `Система и данные`.
  - Wire live Router save/load (`window.api.provider.getStatus` / `save` with custom URL toggle, masked key state, 4 model inputs + presets), persistent agent/terminal settings, auto-title switch, reset, and real update check.
- Update `src/renderer/src/chat-sessions.ts` to respect `autoTitle` setting and use `window.api?.agent?.generateTitle` when a router key + fast model are configured, falling back smoothly to `generatePermanentTitle(message)` when unconfigured/offline/browser-demo.

### Task 5: Clean obsolete tests, update & add unit/e2e tests, update DESIGN.md, and verify everything
- Remove obsolete tests for deleted modules; keep/update unit tests including `tests/openrouter-settings.test.cjs` (`RouterSettings` + 4 models + `fastModel` title gen + `ChatService.embed`) and `tests/e2e/demo-renderer.test.cjs`.
- Update `DESIGN.md` to reflect real router settings, minimal stubs, and light-model title generation.
- Run `npm run typecheck`, `npm test`, and `npm run test:e2e`, and visually verify Settings tabs via screenshots.
