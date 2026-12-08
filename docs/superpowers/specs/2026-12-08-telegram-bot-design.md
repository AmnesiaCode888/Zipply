# Telegram Bot Control Integration — Design Spec

## Goal
Allow Zipply users to configure their own Telegram Bot token in Settings (`#settings-workspace` -> **Telegram**), securely pair their Telegram account via a one-time pairing code, and control Zipply from Telegram with native Bot API 9.x AI streaming (`sendMessageDraft` + `can_stop`), colored inline buttons (`style: "primary" | "success" | "danger"`), custom emoji icons (`icon_custom_emoji_id` with graceful fallback), expandable thinking/toolkit blocks (`<blockquote expandable>`), interactive sandbox/question approvals, and full project/session management synced with `SessionStore`.

## Architecture & Module Boundaries

### 1. Shared Contracts (`src/shared/telegram.ts`)
- `TelegramBotStatus`: `'unconfigured' | 'stopped' | 'starting' | 'running' | 'error'`
- `TelegramPairedUser`: `{ userId: number; username?: string; firstName?: string; pairedAt: number; activeSessionId?: string; activeFolderPath?: string }`
- `TelegramBotState`: `{ enabled: boolean; hasToken: boolean; status: TelegramBotStatus; botUsername?: string; botFirstName?: string; error?: string; pairedUsers: TelegramPairedUser[]; pairingCode?: { code: string; expiresAt: number } }`
- `TelegramSettingsPayload`: token save/clear, enable/disable toggle, pairing code generation, user unlinking.
- IPC channel constants: `TELEGRAM_STATE_CHANNEL = 'telegram:state'`, `telegram:getState`, `telegram:saveToken`, `telegram:clearToken`, `telegram:setEnabled`, `telegram:generatePairCode`, `telegram:unlinkUser`.

### 2. Main Process Telegram Subsystem (`src/main/services/telegram/`)
- **`TelegramBotClient.ts`**:
  - Zero-dependency HTTP client over Node `fetch` for Telegram Bot API (`https://api.telegram.org/bot<token>/<method>`).
  - Supports `getMe`, `getUpdates` (long polling with `AbortSignal`), `sendMessage`, `editMessageText`, `sendMessageDraft` (`draft_id`, `text`, `parse_mode`, `can_stop`, `keep_on_stop`), `answerCallbackQuery`, `sendChatAction`, `getFile`, `sendDocument`, `sendPhoto`, `setMyCommands`.
  - Supports `InlineKeyboardButton` `style?: 'primary' | 'success' | 'danger'` and `icon_custom_emoji_id?: string`.
  - Automatic graceful fallback: if Telegram API rejects `icon_custom_emoji_id` (e.g. bot lacks custom emoji privilege) or `sendMessageDraft` (unsupported client/endpoint), retries without the unsupported field or falls back to `editMessageText`.
- **`TelegramConfigStore.ts`**:
  - Persists bot token encrypted in `SecretStore` under key `zipply_telegram_bot_token`.
  - Persists non-secret state (`enabled`, `pairedUsers`, per-user active `sessionId` / `folderPath`) in `AppStorage` under key `zipply_telegram_bot_config` (`^zipply_[a-zA-Z0-9_]+$`).
  - Manages in-memory one-time 6-character pairing codes with 5-minute TTL.
- **`TelegramHtmlFormatter.ts`**:
  - Converts agent Markdown (headings, bold, italic, strikethrough, inline code, fenced code blocks, links) to safe Telegram HTML.
  - Formats thinking & toolkit stages into `<blockquote expandable>...</blockquote>`.
  - Splits oversized messages cleanly at line/word boundaries within Telegram's 4096-char limit without breaking HTML tags.
- **`TelegramRunBridge.ts`**:
  - Implements `AgentEventSink` to bridge a single agent run to a Telegram chat.
  - Streams assistant text via `sendMessageDraft` (throttled ~150 ms, `can_stop: true`, `keep_on_stop: true`).
  - Maintains a live status/toolkit message updated via `editMessageText` showing current stage, tool calls count, and an inline toggle button (`style: "primary"`) to expand/collapse detailed tool call logs.
  - Routes `approval_request` and `question_request` events to Telegram inline keyboards with colored buttons (`success` for Approve, `danger` for Reject, `primary` for Trust Folder / options) and resolves them via `AgentInteractionBroker`.
  - Finalizes response via `sendMessage` (split if > 4096 chars) and forwards generated attachments if present.
- **`TelegramBotService.ts`**:
  - Orchestrates bot lifecycle (`start`, `stop`, `restart`, `getState`, `onStateChange`).
  - Long-polling loop handling `message`, `callback_query`, and `stopped_message_generation` (immediately cancels active run via `AgentRunService`).
  - Auth gate: unauthenticated users only get pairing prompt unless sending `/start <valid_code>`.
  - Commands & interactive menus:
    - `/start`, `/menu` — main dashboard with active project/chat and colored inline buttons.
    - `/projects` — list existing projects (from `SessionStore` / `TrayCoordinator` projects + custom folder creation) and switch active project.
    - `/chats` — list chats in the active project and switch active chat.
    - `/newchat` — create a new `PersistedChatSession` in `SessionStore` for the active project.
    - `/newproject <name_or_path>` — create/register a project folder and start a chat in it.
    - `/status` — active project, chat, model, and run state.
    - `/stop` — abort active agent run.
    - `/help` — command reference.
  - Regular text messages (and supported document/photo attachments) append to the active `PersistedChatSession` in `SessionStore`, trigger `AgentRunService.execute(...)` (or `steer` if a run is already active in that session), and persist the assistant response back to `SessionStore`.

### 3. Agent Runtime Event Sink (`AgentEventSink`)
- Extract `AgentEventSink` interface (`send(event: AgentEvent): void`, `isDestroyed(): boolean`, `id: string | number`, `onceDestroyed(cb: () => void): void`) used by `AgentRunService` and `AgentInteractionBroker` instead of requiring `Electron.WebContents` directly.
- Provide `WebContentsEventSink` (for Electron renderer windows) and `CompositeEventSink` (broadcasts to both `TelegramRunBridge` and any open renderer window so desktop UI stays synchronized).
- Add programmatic `resolveApproval(approvalId, approved, trustFolder?)` and `resolveQuestion(questionId, answer)` methods on `AgentInteractionBroker` so Telegram callback queries resolve pending interactions cleanly.

### 4. IPC, Preload & Settings UI
- `src/main/ipc/TelegramIpcHandler.ts`: registers IPC handlers and broadcasts state changes to main window.
- `src/preload/index.ts` & `src/preload/index.d.ts`: exposes `window.api.telegram`.
- `src/renderer/src/settings/sections/telegram.ts` + `src/renderer/index.html` + `src/renderer/src/settings-view.ts`:
  - Adds **Telegram** section in Settings sidebar (`data-settings-section="telegram"`).
  - Follows `DESIGN.md`: `#171717` cards, `0.4px` micro-outline, masked token input, Save/Check & Clear buttons, Enable toggle, live bot status badge (`@username`), one-time pairing code generator with 5-minute countdown & copy button, and list of paired users with Unlink action.

## Testing Strategy
- Unit tests in `tests/telegram-formatter.test.cjs` for Markdown -> Telegram HTML conversion, `<blockquote expandable>`, and 4096-char splitting.
- Unit tests in `tests/telegram-config-store.test.cjs` for `SecretStore` + `AppStorage` persistence and pairing code generation/expiration/verification.
- Unit tests in `tests/telegram-bot-client.test.cjs` with mocked `fetch` verifying `sendMessageDraft` (`can_stop`, `keep_on_stop`), colored `InlineKeyboardButton.style`, `icon_custom_emoji_id` fallback on API error, and `stopped_message_generation` handling.
- Unit tests in `tests/telegram-bot-service.test.cjs` verifying auth gating, `/start <code>` pairing, project/chat switching, `/stop`, and `AgentRunBridge` draft streaming + approval callbacks.
- Existing `npm run typecheck` and `npm test` (including `architecture-cycles.test.cjs`) must pass.
