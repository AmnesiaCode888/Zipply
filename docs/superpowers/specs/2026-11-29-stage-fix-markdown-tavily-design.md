# Оптимизация `stage_message`, форматирование сообщений и тул веб-поиска Tavily

**Дата:** 2026-11-29  
**Статус:** На согласовании

---

## 1. Цель и состав

1. **Оптимизация `stage_message` и исправление порядка событий в `AgentRunner`:**
   - Устранить лишние холостые раунды, жирные схемы/промпты и рассинхрон порядка событий при батчинге `[stage_message(start), web_search(...)]`.
2. **Форматирование сообщений (Markdown) в чате:**
   - Безопасный, без `innerHTML`, потоковый рендер Markdown в ответах ИИ, сохранённых/сидовых ответах и лёгкое инлайн-форматирование в карточках этапов.
3. **Проработанный инструмент веб-поиска `web_search` (Tavily):**
   - Новый V2-тул на базе `ToolBase` с поддержкой глубины, фильтров по доменам/времени/теме, безопасным усечением под бюджет токенов, привязкой к активной карточке этапа в UI (`icon-search`) и чтением ключа из настроек (`tavilyApiKey`) + фоллбэком на `.tavily` / `TAVILY_API_KEY`.

---

## 2. Оптимизация `stage_message` и `AgentRunner`

### 2.1. Сжатие схемы и результата (`StageMessageTool.ts`)
- Короткие, точные описания без воды на английском/русском (~в 2.5 раза меньше токенов на каждый запрос):
  - `action`: `'start' | 'finish'`
  - `message`: обязательная строка (1–500 символов)
  - `previous_result?`: опциональный итог предыдущего незакрытого этапа при `'start'` (при `'finish'` пустое/лишнее значение игнорируется вместо ошибки валидации, чтобы не провоцировать лишний платный retry-раунд).
- Возврат модели: минимальный `formattedContent: 'ok'`, без дублирующего текста в истории.

### 2.2. Исполнение `stageControl` в реальном времени и привязка `stageId` (`AgentRunner.ts` + `shared/agentEvents.ts`)
- В `shared/agentEvents.ts` события `tool_start`, `tool_progress`, `tool_result` получают опциональное поле `stageId?: string`.
- В `AgentRunner.ts`:
  - `stageControl` обрабатывается **немедленно внутри `emitToolEvent`**, как только завершается вызов `stage_message`, а не после завершения всего `ToolExecutor.executeCalls`.
  - Поскольку `StageMessageTool` имеет `parallelSafe: false`, при батче `[stage_message(start), web_search(...)]` `stage_message` выполняется первым как барьер → немедленно эмитит `stage_start` → и сразу следующие тулы батча получают актуальный `stageId: activeStage.id` в своих `tool_start` / `tool_progress` / `tool_result` событиях!
  - Повторная проверка `stageControl` в post-loop убирается (исключён двойной вызов).

### 2.3. Инструкция в `PromptProviders.ts`
- `OutputStyleProvider` явно требует:
  - При вызове рабочих инструментов в новом этапе вызывать `stage_message(action="start", ...)` **в том же ответе вместе с первым рабочим тулом**, не тратя отдельный пустой раунд только на объявление.
  - Переписывать этап итогом через `stage_message(action="finish", ...)` (или `previous_result` в следующем `start`).
  - Итоговый ответ писать обычным Markdown-текстом без вызова `stage_message`.

---

## 3. Форматирование сообщений (Markdown)

### 3.1. Парсер `src/renderer/src/markdown.ts`
- Чистый DOM-парсер (`renderMarkdown(text: string): DocumentFragment` и `renderInlineMarkdown(text: string): DocumentFragment`) без `innerHTML` и без сторонних зависимостей:
  - **Блоки:** абзацы, fenced-блоки кода (` ```lang ... ``` `) с указанием языка, заголовки (`#`–`###`), маркированные (`- ` / `* `) и нумерованные (`1. `) списки, цитаты (`> `), разделители (`---`).
  - **Инлайн:** `**жирный**`, `*курсив*` / `_курсив_`, `~~зачёркнутый~~`, `` `код` ``, ссылки `[текст](url)` (разрешаются **только** протоколы `http:` и `https:`, атрибуты `target="_blank" rel="noopener noreferrer"`).
- **Потоковый рендер (`createReplyStream` в `chat-timeline.ts`):**
  - Накапливает сырой текст `rawText` по мере прихода `token`-чанков и перерисовывает `.chat-reply-copy` через `requestAnimationFrame` (`replaceChildren(renderMarkdown(rawText))`), сохраняя плавный `ResizeObserver` роста `.chat-reply-stream`.
  - В `bubble(text, 'assistant')` (сидовые/готовые ответы) также используется `renderMarkdown(text)`.
  - В `activity-message.ts` текст заголовка этапа и строк действий поддерживает лёгкое инлайн-форматирование (`renderInlineMarkdown` для `` `код` `` / `**жирный**`) с сохранением анимации `lineWipe` (`oldText` читается из `copy.textContent`).

### 3.2. Стили (`src/renderer/src/assets/chat.css`)
- Стили внутри `.chat-message-assistant`: компактные отступы у абзацев, списков, заголовков, цитат (`border-inline-start: 2px solid var(--outline)`), тёмных блоков `pre` / `code` (`background: rgb(0 0 0 / 28%)`, `border-radius: 10px`, горизонтальный скролл) и аккуратных ссылок цвета акцента (`color: color-mix(in srgb, var(--accent) 78%, white)`).

---

## 4. Проработанный инструмент веб-поиска `web_search` (Tavily)

### 4.1. Источники ключа Tavily
1. `config.tavilyKey` — сохраняется в `SecretStore` под ключом `'tavilyApiKey'` через настройки («Роутер и модели» → поле `Tavily API-ключ`, `ProviderStatus.hasTavilyKey`, `ProviderSettingsInput.tavilyApiKey`).
2. Файл `.tavily` в корне `workspacePath` (или `process.cwd()`) либо в домашней директории (`~/.tavily`): поддерживается либо голая строка ключа (`tvly-...`), либо `TAVILY_API_KEY=...` / `KEY=...` (игнорируются комментарии `#`).
3. Переменная окружения `process.env.TAVILY_API_KEY`.

### 4.2. Контракт `TavilySearchTool` (`src/main/agent/tools/TavilySearchTool.ts`)
- **Имя:** `web_search`
- **Политика:** `domain: 'web'`, `mutates: false`, `parallelSafe: true`, `cacheable: true`, `skipApproval: true` (без диалога подтверждения, регистрируется в `ZipplyAgent`).
- **Параметры:**
  - `query`: `string` (обязательный, поисковый запрос)
  - `search_depth`: `'basic' | 'advanced'` (по умолчанию `'basic'`)
  - `topic`: `'general' | 'news' | 'finance'` (по умолчанию `'general'`)
  - `max_results`: `number` (1–10, по умолчанию `5`)
  - `time_range`: `'day' | 'week' | 'month' | 'year'` (опционально)
  - `include_domains`: `string[]` (опционально)
  - `exclude_domains`: `string[]` (опционально)
  - `include_answer`: `boolean` (по умолчанию `true`)
- **Отображение (`getDisplayInfo`):** `{ label: 'Ищу в интернете', targetName: query }`.
- **Выполнение:**
  - `POST https://api.tavily.com/search` с таймаутом `20_000` мс и передачей `abortSignal` (плюс опция инъекции транспорта для чистых unit-тестов).
  - При отсутствии ключа возвращает понятную ошибку с подсказкой указать ключ в настройках или `.tavily`.
  - Форматирует результаты компактно для экономии токенов (краткий `answer`, заголовок, URL, обрезанный сниппет до ~400 символов на результат).
  - Передаёт `data: { toolIcon: 'search', resultCount, query }`.

### 4.3. Отображение рабочих тулов внутри этапа (`chat-live.ts`)
- При получении `tool_start` (для обычных тулов, не скрытых `hideFromActivity`):
  - Находит активную карточку по `event.stageId` (или создаёт фоллбэк-этап, если модель вызвала тул без `stage_message`).
  - Добавляет строку в `.activity-actions` с `displayLabel` / `displayTarget` и иконкой по инструменту (`web_search` → `icon-search`), автоматически обновляя счётчик действий и показывая шеврон раскрытия.
- При `tool_result`: при ошибке помечает или обновляет иконку/текст строки.

---

## 5. План тестирования

1. **`tests/stage-message-tool.test.cjs`:**
   - Проверка сжатой схемы и `formattedContent === 'ok'`.
   - Проверка батча `[stage_message(start), mock_tool]` в одном раунде: `stage_start` приходит **раньше** `tool_start`, а `tool_start` и `tool_result` несут `stageId` открытого этапа.
2. **`tests/tavily-search-tool.test.cjs`:**
   - Валидация параметров `web_search`, приоритет ключей (`config.tavilyKey` > `.tavily` в workspace/home > `TAVILY_API_KEY`), парсинг `.tavily` формата `tvly-...` и `TAVILY_API_KEY=...`, обработка HTTP-ошибок и усечение сниппетов, регистрация в `ZipplyAgent`.
3. **`tests/openrouter-settings.test.cjs`:**
   - Сохранение/удержание `tavilyApiKey` в `SecretStore` и выдача в `getChatConfig().tavilyKey` / `hasTavilyKey`.
4. **`tests/e2e/demo-renderer.test.cjs`:**
   - Markdown-форматирование в потоковом ответе (`**жирный**`, `` `код` ``, блок `pre code`, список, безопасная ссылка `https://...` и блокировка `javascript:`), инлайн-форматирование в карточке этапа.
   - Появление `tool_start` (`web_search`) внутри активного этапа: отображение шеврона, счётчика `1 действие`, иконки `icon-search`, раскрытие списка.
   - Поле `Tavily API-ключ` в настройках («Роутер и модели»).
