# Telegram Bot Control Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Telegram Bot settings section (token in `SecretStore`, one-time pairing code, paired user management) and a full-featured Telegram Bot service in `src/main/services/telegram/` with Bot API 9.x AI streaming (`sendMessageDraft` + `can_stop`), colored inline buttons (`style: "primary" | "success" | "danger"`), custom emoji icons (`icon_custom_emoji_id` with fallback), expandable thinking/toolkit blocks, interactive approvals/questions, and project/chat management synced with `SessionStore`.

**Architecture:** Extract `AgentEventSink` in `AgentRunService` and `AgentInteractionBroker` so agent runs and approvals work without requiring an open `BrowserWindow`. Build a zero-dependency `TelegramBotClient` over `fetch`, `TelegramConfigStore` over `AppStorage` + `SecretStore`, `TelegramHtmlFormatter`, `TelegramRunBridge`, and `TelegramBotService`, wired into `main/index.ts`, `TelegramIpcHandler`, `preload`, and `src/renderer/src/settings/sections/telegram.ts`.

**Tech Stack:** TypeScript, Electron (`safeStorage`, `ipcMain`), Node `fetch` + `node:test` + `esbuild` for unit tests.

**Spec:** `docs/superpowers/specs/2026-12-08-telegram-bot-design.md`

---

### Task 1: Shared Telegram Types & IPC Contracts
- **Files:** Create `src/shared/telegram.ts`
- **Deliverable:** Types for `TelegramBotStatus`, `TelegramPairedUser`, `TelegramBotState`, `TelegramPairingCode`, and IPC channel constants.

### Task 2: `AgentEventSink` Abstraction & Programmatic Interaction Resolution
- **Files:** Modify `src/main/ipc/AgentInteractionBroker.ts`, `src/main/services/AgentRunService.ts`, `src/main/ipc/AgentIpcHandler.ts`
- **Deliverable:** `AgentEventSink` interface (structurally satisfied by `Electron.WebContents`), `resolveApproval` / `resolveQuestion` methods on `AgentInteractionBroker`, and `AgentIpcHandler.getRuns()` / `getInteractions()` / `executeExternal(...)` accessors for `TelegramBotService`.

### Task 3: `TelegramHtmlFormatter` (TDD)
- **Files:** Create `src/main/services/telegram/TelegramHtmlFormatter.ts`, Test `tests/telegram-formatter.test.cjs`
- **Deliverable:** Markdown -> Telegram HTML converter, `<blockquote expandable>` builder for thinking/toolkit, and 4096-char safe splitter.

### Task 4: `TelegramConfigStore` (TDD)
- **Files:** Create `src/main/services/telegram/TelegramConfigStore.ts`, Test `tests/telegram-config-store.test.cjs`
- **Deliverable:** Encrypted token storage in `SecretStore`, config/paired-users/active-session persistence in `AppStorage`, and 5-minute TTL one-time pairing codes.

### Task 5: `TelegramBotClient` (TDD)
- **Files:** Create `src/main/services/telegram/TelegramBotClient.ts`, Test `tests/telegram-bot-client.test.cjs`
- **Deliverable:** Native `fetch`-based Bot API client supporting `getUpdates`, `getMe`, `sendMessage`, `editMessageText`, `sendMessageDraft` (`can_stop`, `keep_on_stop`), `answerCallbackQuery`, `sendChatAction`, `getFile`, `sendDocument`, `sendPhoto`, `setMyCommands`, colored `InlineKeyboardButton.style`, and `icon_custom_emoji_id` with automatic fallback on API rejection.

### Task 6: `TelegramRunBridge` & `TelegramBotService` (TDD)
- **Files:** Create `src/main/services/telegram/TelegramRunBridge.ts`, `src/main/services/telegram/TelegramBotService.ts`, Test `tests/telegram-bot-service.test.cjs`
- **Deliverable:** Pairing auth (`/start <code>`), project/chat selection & creation (`/projects`, `/chats`, `/newchat`, `/newproject`, `/menu`, `/status`, `/stop`, `/help`), `sendMessageDraft` streaming + `stopped_message_generation` cancel, expandable toolkit toggle, and colored approval/question callbacks.

### Task 7: IPC, Preload & Main Process Wiring
- **Files:** Create `src/main/ipc/TelegramIpcHandler.ts`, Modify `src/main/index.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`
- **Deliverable:** `window.api.telegram` exposed to renderer, lifecycle managed on app ready & quit.

### Task 8: Settings UI Section (`Telegram`)
- **Files:** Create `src/renderer/src/settings/sections/telegram.ts`, Modify `src/renderer/index.html`, `src/renderer/src/settings-view.ts`, `src/renderer/src/assets/window.css` (if needed)
- **Deliverable:** `Telegram` sidebar item & settings section matching `DESIGN.md` (`#171717` cards, `0.4px` micro-outline, token input, status badge, pairing code generator with timer/copy, paired accounts list).

### Task 9: Full Verification
- **Commands:** `npm run typecheck`, `npm test`, `npm run build`
