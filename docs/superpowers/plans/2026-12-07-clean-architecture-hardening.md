# Clean Architecture Hardening & Critical Bugfixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate all 13 runtime circular dependencies, fix verified critical/high production bugs across main/agent/IPC/voice/renderer, and clean egregious duplication/leaks without breaking any existing functionality or passing tests.

**Architecture:** Extract pure leaf modules (`voice-audio-dsp.ts`, `code-preview-helpers.ts`, `systemRole.ts`, `agentWorkspacePath.ts`, `LspClient.ts`, `onnx-env.ts`) while preserving public re-exports for zero caller breakage; apply strict TDD (`RED -> GREEN -> REFACTOR`) for every bugfix and verify with `npm run typecheck`, `npm test`, and `npm run test:e2e`.

**Tech Stack:** Electron 33, TypeScript (`tsconfig.node.json` / `tsconfig.web.json`), Vite, `node --test`, `esbuild`, `playwright-core`, `onnxruntime-web`.

**Audit Spec:** [architecture-audit.md](file:///C:/Users/amnesia/.gemini/antigravity/brain/edaf6f00-30bd-48f3-beca-3441e32fbcf1/architecture-audit.md)

## Global Constraints
- Preserve all existing public exports/contracts used by existing unit and E2E tests.
- Follow strict TDD (`RED -> GREEN -> REFACTOR`): write a failing test reproducing each bug/invariant, watch it fail, implement minimal fix, verify green.
- Never remove runtime dependencies required by Electron main/renderer (`typescript`, `pyright`, etc.) or test-imported stubs (`voice-audio-stub.ts`).

---

### Task 1: Break all 13 runtime circular dependencies across Voice, Viewers, and Main Agent/Services

**Files:**
- Create: `src/renderer/src/voice/voice-audio-dsp.ts`
- Modify: `src/renderer/src/voice/wav-encoder.ts`, `src/renderer/src/voice/wakeword-engine.ts`, `src/renderer/src/voice/speech-query-recorder.ts`, `src/renderer/src/voice/personal-wake-calibrator.ts`, `src/renderer/src/voice/silero-vad-runner.ts`, `src/renderer/src/voice/wakeword-onnx-runner.ts`, `src/renderer/src/voice/speaker-verifier.ts`
- Create: `src/renderer/src/viewers/code-preview-helpers.ts`
- Modify: `src/renderer/src/workspace-diff-view.ts`, `src/renderer/src/viewers/preview-router.ts`, `src/renderer/src/viewers/universal-preview-modal.ts`, `src/renderer/src/viewers/archive-viewer.ts`, `src/renderer/src/viewers/audio-player.ts`, `src/renderer/src/viewers/notebook-viewer.ts`
- Create: `src/main/agent/services/chat/systemRole.ts`
- Modify: `src/main/agent/core/SystemPromptPipeline.ts`, `src/main/agent/services/chat/messageSanitizer.ts`
- Create: `src/main/agent/core/agentWorkspacePath.ts`
- Modify: `src/main/services/pathUtils.ts`, `src/main/agent/core/AgentRunner.ts`, `src/main/agent/core/ToolExecutor.ts`, `src/main/agent/core/ProjectRulesLoader.ts`, `src/main/agent/tools/TerminalTool.ts`, `src/main/agent/tools/EditFileTool.ts`, `src/main/agent/tools/WriteFileTool.ts`, `src/main/agent/tools/fs/fsShared.ts`
- Test: `tests/architecture-cycles.test.cjs`

- [ ] **Step 1: Write failing architecture test asserting 0 runtime circular dependencies across `src/`**
- [ ] **Step 2: Run `node --test tests/architecture-cycles.test.cjs` and observe FAIL (13 cycles reported)**
- [ ] **Step 3: Extract `voice-audio-dsp.ts`, `code-preview-helpers.ts`, `systemRole.ts`, and `agentWorkspacePath.ts` (with backwards-compatible re-exports where external callers/tests import from original modules)**
- [ ] **Step 4: Run `node --test tests/architecture-cycles.test.cjs`, `npm run typecheck`, and voice/fs unit tests to verify PASS**

---

### Task 2: Harden Main Process Security, IPC Crashes, Upload Validation & Shutdown Lifecycle

**Files:**
- Modify: `src/main/services/DocumentUploads.ts` (`saveDocument` extension check + concurrent `runQuietParse` refcounted console filter)
- Modify: `src/main/ipc/agentIpcTypes.ts` (safe payload/frame guards), `src/main/ipc/AgentInteractionBroker.ts`, `src/main/ipc/DebugIpcHandler.ts`, `src/main/ipc/AgentIpcHandler.ts`, `src/main/ipc/WorkspaceIpcHandler.ts`
- Modify: `src/main/services/context/WorkspaceContextDb.ts` (`flush()` `dirty` flag ordering)
- Modify: `src/main/services/ZipplyAuthService.ts` (`startLoopbackServer` URL parse guard)
- Modify: `src/main/services/ProviderSettings.ts` (`load()` JSON guard, key validation before state write, `importGuestModels` auth sync)
- Modify: `src/main/services/changes/GitChangesDriver.ts` (`child.stdin.on('error')` guard)
- Modify: `src/main/services/LocalSttService.ts` (track active download child process + kill on `dispose()`, remove hardcoded `D:\tmp\hf-cache`)
- Modify: `src/main/index.ts` (immediate exit/return on duplicate instance lock failure, single-pass `before-quit`, `await codeContext.dispose()`)
- Test: `tests/main-hardening.test.cjs`

- [ ] **Step 1: Write failing tests for `saveDocument` bad extensions, concurrent `runQuietParse`, malformed `ipcMain.on` payloads, `WorkspaceContextDb.flush()` error retention, malformed `ProviderSettings` JSON, and loopback callback malformed URL**
- [ ] **Step 2: Run `node --test tests/main-hardening.test.cjs` and observe FAIL**
- [ ] **Step 3: Implement minimal defensive fixes across main services, IPC handlers, and `src/main/index.ts`**
- [ ] **Step 4: Run `node --test tests/main-hardening.test.cjs`, `tests/attachments-storage.test.cjs`, `tests/provider-settings.test.cjs`, `tests/zipply-auth.test.cjs`, `tests/security-hardening.test.cjs`, and `npm run typecheck`**

---

### Task 3: Fix Agent Core Reliability & Extract Shared `LspClient`

**Files:**
- Modify: `src/main/agent/services/TerminalSessionManager.ts` (`runInSession` `entry.busy` reset + process interrupt on `abortSignal`)
- Modify: `src/main/agent/core/AgentRunner.ts` (wrap `stageHandler.execute` in `try/catch` + `abortSignal` check, remove duplicate `toolCall.id` loop)
- Modify: `src/main/agent/services/ChatService.ts` (fail fast on invalid `baseUrl` before `retryWithBackoff`)
- Modify: `src/main/agent/core/ContextCompactor.ts` (immutable `part` clone in `truncateMessageForSummary`)
- Modify: `src/main/agent/services/chat/messageSanitizer.ts` (track real-user indices across merged user messages for media retention)
- Create: `src/main/agent/services/LspClient.ts`
- Modify: `src/main/agent/services/PythonAnalysis.ts`, `src/main/agent/services/GenericLanguageAnalysis.ts`
- Test: `tests/agent-reliability.test.cjs`

- [ ] **Step 1: Write failing tests for `TerminalSessionManager.runInSession` abort recovery, `AgentRunner` failing `stage_message`, invalid URL fast-fail in `ChatService`, non-mutating `ContextCompactor.compactAsync`, merged synthetic user message attachment retention, and `PythonAnalysis` outside-root rejection**
- [ ] **Step 2: Run `node --test tests/agent-reliability.test.cjs` and observe FAIL**
- [ ] **Step 3: Implement fixes and extract shared `LspClient.ts`**
- [ ] **Step 4: Run `node --test tests/agent-reliability.test.cjs`, `tests/terminal-session-manager.test.cjs`, `tests/stage-message-tool.test.cjs`, `tests/request-optimization.test.cjs`, `tests/code-intelligence-extensions.test.cjs`, and `npm run typecheck`**

---

### Task 4: Fix Voice IPC, Overlay CSS, and ONNX Runner Disposal Races

**Files:**
- Modify: `src/main/ipc/VoiceAssistantIpcHandler.ts` (forward `concise` in `validateVoiceTurnStartRequest`)
- Modify: `src/preload/index.d.ts` (align `voice.startTurn` return type)
- Modify: `src/main/services/VoiceOverlayWindow.ts` (remove stray `}` before `.dots span`, clean up `mainWindow` listeners in `dispose()`)
- Create: `src/renderer/src/voice/onnx-env.ts`
- Modify: `src/renderer/src/voice/silero-vad-runner.ts`, `src/renderer/src/voice/smart-turn-runner.ts`, `src/renderer/src/voice/wakeword-onnx-runner.ts`, `src/renderer/src/voice/speaker-verifier.ts`
- Test: `tests/voice-hardening.test.cjs`

- [ ] **Step 1: Write failing tests for `validateVoiceTurnStartRequest` preserving `concise`, `VoiceOverlayWindow` valid `@media (prefers-reduced-motion: reduce)` CSS, and concurrent `dispose()` during `init()` on ONNX runners**
- [ ] **Step 2: Run `node --test tests/voice-hardening.test.cjs` and observe FAIL**
- [ ] **Step 3: Implement IPC/overlay/ONNX fixes and centralize `onnx-env.ts`**
- [ ] **Step 4: Run `node --test tests/voice-hardening.test.cjs`, `tests/voice-assistant.test.cjs`, `tests/wakeword.test.cjs`, and `npm run typecheck`**

---

### Task 5: Fix Renderer Critical Bugs, Memory Leaks & CSS Duplication

**Files:**
- Modify: `src/renderer/src/chat-live.ts`, `src/renderer/src/composer.ts`, `src/renderer/src/chat-sessions.ts` (`settle` vs `activeTurn` silent message drop, `attachRawEntries` cross-chat race, draft cleanup on `removeChat`)
- Modify: `src/renderer/src/chat-timeline.ts` (strict `${folderPath}::${relPath}` cache scoping + `revokeAttachmentPreviews`, clear `activeChatAudio` on `pause`)
- Modify: `src/renderer/src/workspace-changes-view.ts` (clear `selectedDiff = null` before `render()`, fix `.ws-diff-scroll` selector)
- Modify: `src/renderer/src/composer-voice.ts` (`'router'` -> `'voice'`)
- Modify: `src/renderer/src/message-actions.ts` (`pointerdown` drag-to-backdrop guard on `<dialog>`)
- Modify: `src/renderer/src/assets/composer-actions.css` (add `[data-kind='video']`), `src/renderer/src/assets/workspace-panel.css` (remove exact 103-line duplicate block & duplicate `.ws-confirm-bar`)
- Test: `tests/renderer-hardening.test.cjs`

- [ ] **Step 1: Write failing tests for settled turn `addToWork` return & handoff, `attachRawEntries` session isolation helper, `attachmentPreviewCache` cross-workspace isolation, and `workspace-panel.css` deduplication**
- [ ] **Step 2: Run `node --test tests/renderer-hardening.test.cjs` and observe FAIL**
- [ ] **Step 3: Implement minimal fixes in renderer TS and CSS**
- [ ] **Step 4: Run `node --test tests/renderer-hardening.test.cjs`, `tests/composer-editor.test.cjs`, `tests/composer-integration.test.cjs`, `tests/chat-persistence-attachments.test.cjs`, and `npm run typecheck`**

---

### Task 6: Final End-to-End Verification

- [ ] **Step 1: Run `npm run typecheck` (expect exit 0)**
- [ ] **Step 2: Run `node --test tests/architecture-cycles.test.cjs tests/main-hardening.test.cjs tests/agent-reliability.test.cjs tests/voice-hardening.test.cjs tests/renderer-hardening.test.cjs` (expect 100% pass)**
- [ ] **Step 3: Run full `npm test` and compare with baseline (`360/365` baseline -> verify zero regressions and net improvement)**
- [ ] **Step 4: Run `npm run build` and `npm run test:e2e` and compare with baseline**
