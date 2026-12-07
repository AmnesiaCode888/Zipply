# Расширение системы вложений, медиа и промежуточных сообщений (`stage_message`)

## Цель
Улучшить систему прикрепления любых файлов и медиа и управления сообщениями ассистента:
1. Надёжно прикреплять файлы/медиа как к текущему активному этапу в процессе (`target="stage"`), так и к итоговому ответу (`target="reply"`).
2. Поддержать отправку самостоятельных промежуточных сообщений прямо во время работы (`action="message"` / `target="new_message"`), которые закрывают текущий активный этап (если он открыт) и сразу появляются в ленте с текстом и/или вложениями.
3. Поддержать создание нового этапа (`action="start"`) сразу с текстом и вложениями перед запуском тулок в том же раунде.
4. Поддержать все типы медиа и файлов (включая `audio`) из рабочей папки и разрешённых внешних путей (с безопасным копированием внешних файлов в `.zipply/uploads/`), а также поблочное сохранение/восстановление промежуточных сообщений с вложениями.

## Архитектура и потоки данных

### 1. Общие контракты (`src/shared/`)
- `src/shared/attachments.ts`:
  - Добавить `'audio'` в `AttachmentKind` и `ATTACHMENT_KINDS`.
  - Обновить `summarizeAttachmentsForTitle` для `'audio'` (`[Аудио: ...]`).
- `src/shared/agentEvents.ts`:
  - Добавить событие `{ type: 'assistant_message'; message?: string; attachments?: ChatAttachment[]; roundId?: string; requestId?: string }`.
- `src/shared/chatSession.ts` и `src/shared/chatValidation.ts`:
  - Использовать существующее поле `attachments?: ChatAttachment[]` на `PersistedTextBlock` (`isActivity: false`) для точного сохранения вложений каждого отдельного ответа ассистента в пределах одного хода.

### 2. Медиа и внешние файлы (`src/main/services/DocumentUploads.ts`, `src/main/agent/tools/StageMessageTool.ts`)
- `DocumentUploads.ts`:
  - Добавить `AUDIO_MIME_BY_EXTENSION` и `detectAudioMime` (`mp3`, `wav`, `ogg`, `opus`, `flac`, `m4a`, `aac`, `weba`) в `classifyUploadBytes`, не перепутывая `.m4a`/`.weba` с видео.
- `StageMessageTool.ts`:
  - Расширить `action`: `'start' | 'message' | 'attach' | 'finish'`, `target`: `'stage' | 'reply' | 'new_message'`.
  - Для `action="message"` принимать `message` до 4000 символов (с сохранением переносов и Markdown) и/или `attachments` (до 10 файлов), а также необязательный `previous_result` (до 500 символов) для подписи закрываемого активного этапа.
  - Для файлов внутри рабочей папки сохранять прямой относительный путь через `readAttachmentProbe`.
  - Для внешних файлов проверять доступ (`accessMode === 'unrestricted'`, `trustedFolders`, `allowedExternalReadPaths`/`allowedExternalReadRoots`, `os.tmpdir()`, либо запрос через `confirmAction`) и копировать разрешённый файл (до 50 МБ) в `.zipply/uploads/` через `saveAttachment`.

### 3. Оркестрация этапов и батчей (`src/main/agent/core/RunStages.ts`, `AgentRunner.ts`, `ToolExecutor.ts`, `PromptProviders.ts`)
- `RunStages.ts`:
  - Хранить `currentId` (активный этап) и `lastId` (последний этап запуска).
  - При `action === 'message'` или `target === 'new_message'`: закрыть активный этап (если открыт) с `previousResult` (или с `message` для `action === 'finish'`), затем эмитить `assistant_message`.
  - При `action === 'attach'` и `target === 'stage'`: прикреплять к `currentId` (`state: 'working'`), иначе к `lastId` (`state: 'done'`), иначе открыть и закрыть компактный этап с вложениями.
- `AgentRunner.ts` & `ToolExecutor.ts`:
  - Пре-выполнять вызовы `stage_message(action="start" | "message")` в раунде до запуска зависимых тулок (включая вызовы с `attachments`, если до них в батче нет мутирующих/shell-тулок), передавая результат через `ToolExecutionHooks.getPreExecutedResult`, чтобы не вызывать инструмент повторно и сохранить строгий порядок сообщений инструментов.
- `AgentRunService.ts`:
  - Передавать `assistant_message` в `observer.onRunStage`.
- `PromptProviders.ts`:
  - Обновить `<progress_updates>`, явно описав `start` (включая сразу с `attachments`), `attach` (`stage | reply | new_message`), `message` и `finish`.

### 4. Рендерер и сохранение сессий (`chat-timeline.ts`, `chat-live.ts`, `chat.css`, `chatPersistence.ts`, `composer-segments.ts`)
- `composer-segments.ts`: добавить распознавание аудио в `inferClientAttachmentKind`.
- `chat-timeline.ts` & `chat.css`:
  - Добавить `createAssistantMessageReply` для немедленного рендера отдельного сообщения ассистента (текст и/или вложения, с `.chat-reply-footer`).
  - В `renderAttachmentsIntoGroup` / `renderAttachmentFilesList` добавить компактную карточку встроенного аудио-плеера `.chat-audio-card` (`blob:` URL из `resolveAttachmentImageUrl`, Play/Pause, ползунок прогресса, длительность, контекстное меню).
  - Добавить `.icon-audio-bars` для `kind === 'audio'` в `createAttachmentBadgeNode`.
- `chat-live.ts`:
  - Обработать событие `assistant_message` (свёртывание незавершённого стрима раунда и немедленный вывод `.chat-reply`).
  - В `stage_rewrite` сначала гарантировать наличие записи через `enqueueStageRewrite`, затем добавлять `event.attachments`.
- `chatPersistence.ts`:
  - Сохранять `attachments` на каждом `PersistedTextBlock` (`isActivity: false`), включая сообщения только с вложениями; при восстановлении рендерить каждый блок со своими вложениями (с обратной совместимостью для старых сессий с `msg.attachments`).

## Тестирование
- Unit-тесты (`node --test`): контракты (`audio`), хранение и детекция аудио, `StageMessageTool` (`message`, `new_message`, `start` + вложения, внешние пути и отказ доступа), `RunStages`, `AgentRunner` (батч `message` + `start` + тулы, `start` с вложениями), сериализация/восстановление нескольких сообщений с разными вложениями.
- Typecheck & сборка (`npm run typecheck`, `npm run build`).
- Playwright E2E (`tests/e2e/demo-renderer.test.cjs`): проверка промежуточных сообщений с медиа/файлами, этапов с вложениями и тулками внутри, аудио-карточки и сохранения/восстановления.
