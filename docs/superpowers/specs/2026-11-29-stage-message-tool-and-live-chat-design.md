# Zipply V2: Главный инструмент сообщений этапов (`stage_message`) и живой ленты чата

**Дата:** 2026-11-29  
**Статус:** На согласовании

---

## 1. Цель и границы задачи

Спроектировать и подключить **первый основной инструмент архитектуры Zipply V2** — `stage_message` (`StageMessageTool`), через который ИИ управляет живой лентой этапов работы в чате, а также подключить **живой поток событий и ответов** между интерфейсом (`src/renderer/`) и агентом (`window.api.agent`).

### Ключевой принцип модели взаимодействия
1. **Сообщения этапов управляются моделью через `stage_message`:**
   - Перед началом этапа (или чтобы сообщить пользователю о новой задаче/смене шага) модель вызывает `stage_message` (`action: 'start'`, `message: '...'`) — в чате появляется карточка этапа в состоянии `В работе`.
   - По завершении этапа (или при переходе к следующему) модель переписывает текущее сообщение этапа на краткий итог (`action: 'finish'`, `message: '...'`, либо передаёт `previous_result` при следующем `'start'`) — в карточке проигрывается плавная анимация переписывания текста (`message.rewrite`), а статус `В работе` снимается.
2. **Сам `stage_message` — не «тулка» внутри списка действий:**
   - Вызовы `stage_message` не попадают в раскрывающийся список выполненных инструментов (`.activity-actions`) и не отображаются пользователю как внутренний вызов инструмента.
   - При последующем добавлении других V2-тулов (чтение, правки, терминал и т.д.) их шаги будут складываться внутрь `.activity-actions` активного открытого этапа и учитывать счётчик, а при `0` внутренних действий шеврон/раскрытие карточки скрыты.
3. **Конечный ответ — обычный стриминг текста (без вызова тула):**
   - Когда модель готова дать финальный ответ пользователю (или отвечает сразу на простой вопрос без многоэтапной работы), она пишет обычный текст без вызова инструментов; он стримится в `.chat-reply-stream`.
   - Существующий браузерный демо-режим (когда `window.api?.agent?.chat` недоступен, в т.ч. в автономных превью и существующих Playwright-тестах) полностью сохраняется.

---

## 2. Бэкенд-архитектура

### 2.1. Контракт инструмента `StageMessageTool` (`src/main/agent/tools/StageMessageTool.ts`)
Наследуется от `ToolBase` (`src/main/agent/core/ToolBase.ts`).

- **Имя:** `stage_message`
- **Политика (`ToolExecutionPolicy`):**
  - `domain: 'meta'`
  - `mutates: false`
  - `parallelSafe: false` (упорядоченное управление состоянием текущей карточки этапа)
  - `cacheable: false`
  - `skipApproval: true`
  - Новое опциональное поле политики в `ToolBase`: `hideFromActivity?: boolean` (`true` для `stage_message`, чтобы ядро не отправляло `tool_start`/`tool_result` в пользовательскую ленту как строку инструмента).
- **Параметры (`parameters` / JSON schema):**
  - `action`: `'start' | 'finish'` (обязательное поле)
    - `'start'` — открыть новую карточку этапа с текстом `message` («что сейчас делаю / оповещение»).
    - `'finish'` — переписать текущий открытый этап на итоговый текст `message` («что закончил») и закрыть его (`state: 'done'`).
  - `message`: `string` (обязательное поле, 1–500 символов после `trim()`, непустая строка; переводы строк схлопываются до одного пробела/краткого абзаца) — текст для пользователя.
  - `previous_result?`: `string` (опциональное поле, только при `action: 'start'`, до 500 символов) — если предыдущий этап всё ещё в работе, перед открытием нового он переписывается этим итоговым текстом и закрывается.
- **Валидация (`validate`):**
  - Проверяет, что аргументы являются объектом, `action === 'start' || action === 'finish'`, `message.trim().length > 0`, `message.trim().length <= 500`, а `previous_result` (если передан и непустой) является строкой длиной до `500`. При ошибке возвращает понятный русский текст модели (`Ошибка: ...`).
- **Выполнение (`execute`):**
  - Не мутирует проект и ничего не пишет в пользовательский UI напрямую; возвращает структурированный `ToolResult`:
    ```ts
    {
      formattedContent: 'Этап зафиксирован.', // компактное подтверждение для LLM
      success: true,
      data: {
        stageControl: {
          action,
          message,
          ...(previousResult ? { previousResult } : {})
        }
      }
    }
    ```

### 2.2. События протокола (`src/shared/agentEvents.ts`)
В `AgentEvent` добавляются два минималистичных события жизненного цикла карточки этапа:
```ts
| { type: 'stage_start'; stageId: string; message: string; roundId?: string; requestId?: string }
| { type: 'stage_rewrite'; stageId: string; message?: string; state: 'working' | 'done'; roundId?: string; requestId?: string }
```
- `stageId`: уникальный идентификатор этапа внутри запуска (`${agentRunId}:stage_${n}`).
- При `stage_rewrite`:
  - Если `message` передан, UI плавно переписывает заголовок карточки (`createActivityMessage.rewrite`) одновременно со сменой состояния.
  - Если `message` не передан (`undefined`), карточка оставляет прежний текст, но снимает индикатор `В работе` и ставит `data-state="done"`.

### 2.3. Машина состояний этапов в `AgentRunner.ts`
`AgentRunner` ведёт состояние открытого этапа текущего запуска (`activeStage: { id: string; text: string } | null`, счётчик `stageCounter = 0`):

1. **Скрытие служебных событий `stage_message` от ленты инструментов:**
   - В `ToolExecutor.executeCalls` (и/или фильтре `emitToolEvent` в `AgentRunner`) если `tool.getExecutionPolicy(args).hideFromActivity === true`, UI-события `tool_start`, `tool_progress`, `tool_result` для этого вызова **не эмитятся** наружу (`onEvent`), но в истории диалога LLM (`messages` с `tool_calls` и `role: 'tool'`) вызов сохраняется полностью.
   - Внутренние счётчики `toolResultCount` и `silentToolRounds` не учитывают вызовы с `hideFromActivity: true` (чтобы служебные вызовы `stage_message` не попадали в системные сводки вида «Результатов инструментов: N» и не вызывали ложное напоминание `SILENT_TOOL_ROUNDS_BEFORE_UPDATE`), а успешный вызов `stage_message` сбрасывает `silentToolRounds = 0`.
2. **Обработка `data.stageControl` после выполнения раунда инструментов:**
   - При `action === 'start'`:
     - Если `activeStage !== null`: сперва эмитит `{ type: 'stage_rewrite', stageId: activeStage.id, ...(previousResult ? { message: previousResult } : {}), state: 'done', roundId }` и обнуляет `activeStage`.
     - Создаёт новый `stageId = "${agentRunId}:stage_${++stageCounter}"`, устанавливает `activeStage = { id: stageId, text: message }`, эмитит `{ type: 'stage_start', stageId, message, roundId }`.
   - При `action === 'finish'`:
     - Если `activeStage !== null`: эмитит `{ type: 'stage_rewrite', stageId: activeStage.id, message, state: 'done', roundId }` и обнуляет `activeStage`.
     - Если `activeStage === null` (модель вызвала `'finish'` без предварительного `'start'`): чтобы не терять итоговое уведомление, создаёт короткоживущий этап (`stage_start` + сразу `stage_rewrite` -> `'done'`) и не падает.
3. **Завершение этапа перед финальным стримом / окончанием запуска (`finish` или раунд без `toolCalls`):**
   - Как только раунд завершается без `toolCalls` (или запуск переходит к финальному `finish(...)`), если `activeStage !== null`, `AgentRunner` гарантированно эмитит `{ type: 'stage_rewrite', stageId: activeStage.id, state: 'done' }` и обнуляет `activeStage`. Это исключает «зависшие» карточки со статусом `В работе` при ошибках, отмене или забытом вызове `'finish'`.
4. **Доставка нестримингового финального текста (`stream: false`):**
   - Если в финальном ответе провайдер не отдавал чанки по ходу (`!streamed`) и есть `visibleText`, `AgentRunner` эмитит `{ type: 'token', content: response.content, roundId }` перед публикацией истории и `done`.
5. **Учёт `hideFromActivity` в политике `no_progress` и `workUnverified`:**
   - В раундах, где вызывался только `stage_message`, не должно ложно срабатывать правило `expectsWorkspaceChange` / модификации файлов, а в будущих инструментах под этапами реальные мутации продолжат отслеживаться штатно.

### 2.4. Регистрация по умолчанию (`ZipplyAgent.ts`) и системный промпт (`PromptProviders.ts`)
- В `ZipplyAgent` (`src/main/agent/agents/ZipplyAgent.ts`) в конструкторе вызывается `this.addTool(new StageMessageTool())`, поэтому во всех запусках агента `'zipply'` инструмент доступен автоматически (при передаче дополнительных `tools` в `runAgent` `createRunAgent` сохраняет базовые инструменты агента).
- В `PromptProviders.ts` секция `OutputStyleProvider` обновляется так:
  - Короткий прямой вопрос, не требующий поэтапной работы: отвечай сразу обычным текстом потоком (без `stage_message`).
  - Когда начинается работа, смена задачи или важное уведомление: вызывай `stage_message` с `action: "start"` и кратким описанием того, что сейчас будет делаться (1 короткое предложение).
  - По завершении этапа (или перед началом следующего): вызывай `stage_message` с `action: "finish"` (или `previous_result` в новом `"start"`), переписывая сообщение на точный итог того, что сделано.
  - Не дублируй текст `stage_message` обычным текстом ответа в том же раунде. Финальный ответ пользователю в самом конце пиши только обычным текстом без вызова `stage_message`.

---

## 3. Фронтенд-архитектура и живой чат

### 3.1. Общий рендер ленты (`src/renderer/src/chat-timeline.ts`)
Чтобы не дублировать логику между демо-сценарием и живым чатом, общие примитивы выделяются из `chat-demo.ts` в `chat-timeline.ts`:
- `appendChatEntry`, `bubble`, `createTime`, `syncAdjacentTimes`
- `createStageView(title, state, timestamp)` + `stageView.rewrite(nextText, nextState, newTimestamp)` + `stageView.addAction(...)` (для будущих вложенных тулов; пустая без действий карточка скрывает шеврон и не переходит в курсор кнопки)
- `createLiveReplyStream(turn)`:
  - Создаёт `.chat-reply` -> `.chat-message.chat-message-assistant[aria-busy="true"]` -> `.chat-reply-stream` -> `.chat-reply-copy` + `ResizeObserver` (плавный рост высоты как в `chat-demo.ts`).
  - Методы: `appendToken(chunk: string)`, `finish()`, `removeIfEmpty()`.
- `appendErrorNote(turn, message)`: аккуратное сообщение об ошибке в рамках того же `.chat-turn` с временной меткой.

### 3.2. Поведение карточки этапа без внутренних инструментов (`src/renderer/src/assets/chat.css`)
- Когда внутри `.activity-card` ещё нет ни одного `.activity-action` (`.activity-card:not(:has(.activity-action))`):
  - `.activity-chevron` скрыт (`display: none` / `opacity: 0`), кнопка `.activity-toggle` имеет `cursor: default` (клик без списка действий не пытается разворачивать пустую область).
  - Как только будущие V2-инструменты добавят хотя бы один `.activity-action`, раскрытие, направляющая линия и шеврон активируются автоматически.

### 3.3. Живой контроллер чата (`src/renderer/src/chat-live.ts`)
Отвечает за выполнение реальных запросов через `window.api.agent` (если `window.api?.agent?.chat` доступен):
- На каждый активный запуск (`requestId = crypto.randomUUID()` или fallback-ID) подписывается на `window.api.agent.onEvent` и маршрутизирует события строго по `event.requestId === requestId`:
  - `stage_start`: создаёт `createStageView(event.message, 'working')`, привязывает `stagesById.set(event.stageId, view)`, фиксирует `lastStageTimestamp`.
  - `stage_rewrite`: находит `view` по `event.stageId`, обновляет время (если `event.state === 'done'`) и вызывает `view.rewrite(event.message, event.state)`.
  - `token`: создаёт (при первом непустом чанке или любом токене) `createLiveReplyStream(turn)` для текущего `roundId` (и закрывает незакрытые открытые стримы прошлых раундов) и дописывает `event.content`.
  - `round_end`: если для `event.roundId` уже открыт стрим и `event.hasToolCalls === true`, корректно завершает этот стрим (`finish()`), чтобы следующий этап/ответ не мешался в один пузырь.
  - `history`: синхронизирует сохранённую историю переписки `AgentHistoryMessage[]` на объекте чата в `chat-sessions.ts`, чтобы следующий запрос в том же чате шёл с контекстом всех ходов.
  - `error`: переводит незавершённые карточки этапов в `done` (чтобы «В работе» не зависло), завершает активные стримы, выводит `event.message` пользователю и резолвит `finished`.
  - `done`: завершает все открытые стримы и карточки этапов и резолвит `finished`.
- **Поведение при повторной отправке во время работы (`addToWork(text)`):**
  - Добавляет реплику пользователя в текущий `turn` (`appendChatEntry(turn, bubble(text, 'user'))`) и вызывает `window.api.agent.steer(requestId, sessionId, text)`.
- **При удалении активного чата в сайдбаре (`removeChat`):**
  - Если у чата есть активный `requestId`, вызывает `window.api?.agent?.cancel(requestId)` и `window.api?.agent?.discardSession(chat.id)`.

### 3.4. Интеграция в `chat-sessions.ts` и `composer.ts`
- `DemoChatSession` (рефакторинг под единую модель сессии в `chat-sessions.ts`) хранит `history: AgentHistoryMessage[]`, `activeTurn` (с опциональным `cancel()`).
- В `composer.ts`:
  - Если в окружении есть `window.api?.agent?.chat` (Electron-приложение), запускает `startLiveTurn(...)` с `history`, настройками из `toChatConfig(loadSettings())`, `agentId = 'zipply'` и `sessionId = chat.id` (модель, роутер и API-ключ автоматически подставляются на бэкенде из `OpenRouterSettings` / вкладки «Роутер и модели»). Изначальная история сообщений при этом не подсовывает фейковые демо-сиды как AI-историю — в пустом/новом чате `history` начинается с текущего сообщения пользователя.
  - Если `window.api?.agent?.chat` отсутствует (браузерное превью и Playwright e2e-среда без Electron IPC), используется `addDemoTurn(list, text)` из `chat-demo.ts` без изменения поведения.
- Для удобства тестирования и отладки без Electron в `chat-sessions.ts` / `chat-live.ts` сохраняется чистый единый интерфейс `{ addToWork, cancel?, finished }` на `activeTurn`.

---

## 4. Обработка граничных случаев

- **Отсутствует API-ключ роутера в Electron:** `AgentIpcHandler.executeSessionRun` уже перехватывает ошибку `this.provider.getChatConfig()` и отправляет `agent:event` `{ type: 'error', message: 'Укажите API-ключ роутера в настройках.', requestId }` -> пользователь сразу видит в чате понятное сообщение без поломки ленты.
- **Модель забыла закрыть этап (`finish`) и начала стримить ответ:** `AgentRunner` перед отдачей ответа без `toolCalls` и при любом `finish()` закрывает активный этап (`stage_rewrite` -> `state: 'done'`).
- **Модель вызвала `stage_message` `action: 'start'` при открытом предыдущем этапе:** `AgentRunner` последовательно закрывает старый этап (с `previous_result`, если указан, иначе без переписывания текста) и открывает новый.
- **Модель не использовала `stage_message` и ответила напрямую на простой вопрос:** создаётся сразу плавный потоковый ответ `.chat-reply-stream` без лишней пустой карточки этапа.
- **Переключение между чатами во время стриминга / работы этапа:** DOM-элемент `turn` продолжает жить в откреплённом `chat.storage`, фоновый индикатор в сайдбаре остаётся активным, а прокрутка основного контейнера `feed` не сбивается в другом чате.

---

## 5. План тестирования

1. **Бэкенд unit-тесты (`tests/stage-message-tool.test.cjs`):**
   - Валидация параметров `StageMessageTool` (`action`, `message`, `previous_result`, длина, пустая строка).
   - `AgentRunner` + `StageMessageTool`:
     - `start` -> `stage_start`; повторный `start` с `previous_result` -> `stage_rewrite` (`done`) + новый `stage_start`;
     - `finish` -> `stage_rewrite` (`done`);
     - `tool_start` / `tool_result` не эмитятся наружу для `stage_message` (`hideFromActivity: true`), но сохраняются в `messages` истории диалога;
     - незакрытый этап автоматически закрывается перед финальным текстовым ответом и при ошибке/отмене;
     - финальный ответ при `stream: false` корректно отдаёт `token` + `done`;
     - прямой ответ на простой вопрос без `stage_message` не создаёт лишних карточек.
   - Интеграция с `ZipplyAgent`: `stage_message` присутствует в `getTools()`.
2. **E2E-тесты в Chromium (`tests/e2e/demo-renderer.test.cjs`):**
   - Проверка полного живого сценария с моком `window.api.agent`: отправка сообщения -> `stage_start` («В работе») -> `stage_rewrite` (переписывание текста на итог через line-wipe и исчезновение «В работе», без шеврона/пустого списка тулов) -> второй `stage_start` -> потоковые `token` (финальный ответ) + `done`; последующий `steer` во время работы; корректная обработка события `error` (например, «Укажите API-ключ роутера в настройках.»).
   - Полный прогон существующих тестов (`npm test` + `npm run test:e2e`) без регрессий в демо-режиме.
