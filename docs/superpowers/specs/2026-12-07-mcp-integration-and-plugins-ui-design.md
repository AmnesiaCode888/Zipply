# Архитектура MCP и дизайн раздела «Плагины» в Zipply

**Дата:** 2026-12-07  
**Статус:** На ревью у пользователя (перед написанием implementation plan и реализацией Этапа 1)

---

## 1. Назначение и разбиение на этапы

Цель — добавить в Zipply поддержку **Model Context Protocol (MCP)** так, чтобы:
1. В левом верхнем 3-кнопочном переключателе (`#sidebar-workspace`, `#sidebar-voice`, `#sidebar-plugins`) кнопка **«Плагины»** получила максимально лёгкий, понятный и соответствующий `DESIGN.md` интерфейс для настройки MCP.
2. Конфигурации и секреты хранились безопасно в Main Process (`userData` + `SecretStore`), никогда не утекая в незашифрованное хранилище или renderer.
3. Последующее подключение MCP к агенту (Этапы 2–4) не ломало оптимизацию KV-кэша и не раздувало базовый список инструментов `tools[]` лишними тысячами токенов.

### Дорожная карта (4 этапа)

| Этап | Содержание | Статус |
|---|---|---|
| **Этап 1** | Раздел UI «Плагины · MCP» (`#plugins-workspace`), безопасное хранение в `mcp-servers.json` + `SecretStore`, парсер/импортёр `mcpServers` JSON, пресеты быстрого старта, лёгкая ручная проверка подключения (`initialize` + `tools/list` без агента). | **Реализуется сразу после утверждения дизайна** |
| **Этап 2** | Полноценный runtime-менеджер `@modelcontextprotocol/sdk` (`McpRuntimeService`): пул соединений Stdio / Streamable HTTP (+ SSE fallback), таймауты, переподключения, `tools/list_changed`, завершение процессов при выходе из приложения. | Планируется в общем плане |
| **Этап 3** | Интеграция с агентом и токен-оптимизация: сводка включённых серверов в `Zone 1B` (`AvailablePluginsProvider`), мета-инструмент `tool_search` (BM25 + ленивая активация до 5 схем через `AgentRunner.refreshToolDefs()`), санитизация JSON Schema под все провайдеры, `OutputTruncator`. | Планируется в общем плане |
| **Этап 4** | Политика безопасности и экосистема: подтверждения `mcp` / `mcp_connection` в `AgentInteractionBroker`, pinning по SHA-256 отпечатку схемы (защита от rug pull), изоляция от `accessMode === 'unrestricted'`, OAuth 2.1, MCP `prompts` / `resources` в композере, каталог MCP Registry и добавление вкладок навыков/плагинов в `#plugins-workspace`. | Планируется в общем плане |

---

## 2. Дизайн раздела «Плагины» и UX настройки MCP (Этап 1)

### 2.1 Навигация и интеграция в окно (`DESIGN.md`)
- В `src/renderer/index.html` у 3-й кнопки в `.sidebar-sections-main` снимается `disabled` и задаются атрибуты:
  - `id="sidebar-plugins"`, `aria-label="Плагины"`, `title="Плагины"`, `aria-controls="plugins-workspace"`, `aria-pressed="false"`.
- Тип `AppSection` в [voice-types.ts](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/renderer/src/voice/voice-types.ts) и [tray.ts](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/shared/tray.ts) расширяется до `'workspace' | 'voice' | 'settings' | 'plugins'`.
- [section-switcher.ts](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/renderer/src/section-switcher.ts) при активации `'plugins'`:
  - сохраняет состояние левой/правой панели (если уходили из `'workspace'`),
  - скрывает элементы чата (`WORKSPACE_VIEW_SELECTORS`), `#voice-workspace`, `#settings-workspace`, `.sidebar-body` и `.sidebar-collapsed-actions`,
  - переводит [TrayCoordinator.ts](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/main/services/TrayCoordinator.ts) в `'plugins'` (фоновый голос продолжает работать по тем же правилам, что и в `'settings'`),
  - лениво монтирует модуль экрана плагинов (`import('./plugins/plugins-view')`).
- Повторный клик по `#sidebar-plugins`, клик по крестику `.plugins-close` в верхней плашке или `Esc` (когда не открыто внутреннее редактирование) возвращает в `'workspace'` с восстановлением панелей.
- В [window.css](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/renderer/src/assets/window.css) и [sidebar.css](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/renderer/src/assets/sidebar.css) правила для полноэкранного режима без правой панели (`#window-workspace { display: none }`, 3 кнопки в `.window-controls` шириной `126px` / `100px` / `90px`, перетаскивание области заголовка `.plugins-workspace::before`) выравниваются с `'voice'` и `'settings'`.

### 2.2 Визуальная композиция `#plugins-workspace`
Экран следует тем же токенам, что и `#settings-workspace`:
- Фон окна: `#101010`; центральная верхняя плашка `.plugins-topbar.window-panel`: `#202020`, `border-radius: 16px`, обводка `#303030`.
- Центральная колонка шириной `--chat-column-width` (`min(542px, calc(100cqi - 32px))`), выровненная по `--chat-column-start` и адаптирующаяся вплоть до `320 × 300 px`.
- Все карточки используют `#171717`, `border-radius: 20px` и микро-обводку `box-shadow: inset 0 0 0 0.4px var(--control-outline)`.
- Появление/скрытие выдвижной панели добавления и списка найденных инструментов использует направленный переход (`clip-path: inset(...)` + `@property --plugins-editor-offset` + `cubic-bezier(0.36, 0.04, 0.25, 1)`), без `scale`-эффектов и с полным отключением при `prefers-reduced-motion: reduce`.

### 2.3 Пользовательские сценарии (максимально лёгкий UX)
1. **Заголовок внутри колонки:**
   - Название **«MCP-серверы»** и короткая строка-подсказка: *«Внешние сервисы, базы данных и локальные инструменты»*.
   - Две кнопки: акцентная **`+ Добавить`** (`.settings-action-primary`) и **`Вставить JSON`** (`.settings-action-btn`).
2. **Пустое состояние (0 серверов):**
   - Карточка с иконкой `.icon-plugins`, коротким объяснением и двумя кнопками (`Добавить сервер`, `Вставить JSON`).
   - Ряд **«Быстрый старт»** из 4 готовых шаблонов в 1 клик (просто предзаполняют форму без скрытых скачиваний):
     - `Context7` (`https://mcp.context7.com/mcp`, URL) — актуальная документация библиотек;
     - `Filesystem` (`npx -y @modelcontextprotocol/server-filesystem <папка>`, Stdio + кнопка выбора папки);
     - `GitHub` (`https://api.githubcopilot.com/mcp/` + Bearer-токен, URL);
     - `SQLite / Postgres` (шаблон локальной команды с переменной подключения).
3. **Выдвижная карточка добавления / редактирования / импорта (`#plugins-mcp-editor`):**
   - Встраивается прямо над списком серверов внутри колонки (`user-select: text` в полях; никогда не сбрасывается случайным кликом по фону, в отличие от модальных оверлеев).
   - Переключатель режима в шапке карточки: **`Форма`** | **`Вставить JSON`**.
   - **Режим «Форма» (по умолчанию всего 3 видимых поля для старта):**
     - Переключатель транспорта (`.settings-segments`): **`Удалённый (URL)`** | **`Локальный (команда)`**.
     - **Для `URL`:**
       1. Название *(необязательно — если пустое, выводится из домена URL)*.
       2. Ссылка (`https://...`).
       3. Авторизация (сегмент **`Без токена`** | **`Bearer-токен`** | **`Заголовки`**): при выборе `Bearer-токен` появляется одно поле секрета с кнопкой `Показать`; при `Заголовки` — список `Key / Value` с флагом `Секрет`. Если секрет уже сохранён, отображается статус `Токен сохранён` и кнопка замены/очистки.
     - **Для `Локальная команда`:**
       1. Название.
       2. Команда запуска (можно вставить целиком одной строкой, например `npx -y @modelcontextprotocol/server-filesystem C:\Projects`, парсер сам выделит `command` и `args` с учётом кавычек; при необходимости отдельной кнопкой раскрываются `Аргументы` и `Рабочая папка` с выбором каталога).
       3. Переменные и секреты (`+ Добавить переменную` под компактным раскрывающимся блоком — чтобы форма не пугала новичков; имена с `TOKEN/KEY/SECRET/PASS/AUTH` автоматически помечаются как секретные).
     - Внизу формы: компактный выбор политики доверия **`Спрашивать перед вызовом`** (по умолч.) | **`Чтение без запроса`** | **`Доверять`** и кнопки **`Отмена`** / **`Сохранить`**.
   - **Режим «Вставить JSON»:**
     - Единое поле `.settings-textarea` (моноширинное), распознающее стандартные форматы:
       - `{ "mcpServers": { "<name>": { "url", "headers" | "command", "args", "env" } } }` (Claude Desktop, Cursor, Windsurf, документация);
       - `{ "servers": { ... } }` (VS Code);
       - одиночный объект конфигурации `{ "command": ... }` / `{ "url": ... }`.
     - В реальном времени ниже отображается превью распознанных серверов (`Найдено серверов: N`), их транспорт и пометка `Секреты будут зашифрованы через системное хранилище`.
4. **Карточка настроенного сервера (чисто и без лишних деталей):**
   - Верхняя строка: индикатор состояния (`подключён` зелёный, `выключен/не проверялся` серый, `ошибка` красный), название сервера, компактный бейдж (`URL` или `Команда`), свитч вкл/выкл (`.settings-switch`).
   - Вторая строка: URL или команда + результат последней проверки (`12 инструментов` или текст ошибки).
   - Нижняя панель действий: **`Проверить`** (живой тест подключения), **`Инструменты`** (появляется после проверки — плавно раскрывает список найденных тулов `name` + короткое описание), **`Изменить`**, **`Удалить`** (с двухкликовым подтверждением `Удалить?` без лишнего диалога).
5. **Спокойный футер на будущее:**
   - Текст внизу экрана: *«Плагины, готовые наборы инструментов и навыки появятся в будущих обновлениях»*.

---

## 3. Архитектура данных и безопасности (Этап 1)

### 3.1 Shared-контракт (`src/shared/mcp.ts`)
- `McpTransport = 'http' | 'stdio'`
- `McpTrustPolicy = 'ask' | 'read_only_auto' | 'trust'`
- `McpServerPublicView`: метаданные сервера, которые безопасно передавать в Renderer:
  - общие: `id`, `name`, `enabled`, `transport`, `trustPolicy`, `createdAt`, `updatedAt`;
  - HTTP: `url`, `headers: Array<{ key: string; value?: string; isSecret: boolean; hasValue: boolean }>`;
  - Stdio: `command`, `args`, `cwd?`, `env: Array<{ key: string; value?: string; isSecret: boolean; hasValue: boolean }>`;
  - результат проверки: `lastTest?: { status: 'idle' | 'checking' | 'connected' | 'error'; testedAt?: number; serverName?: string; serverVersion?: string; toolCount?: number; tools?: Array<{ name: string; description?: string; readOnlyHint?: boolean }>; error?: string }`.
- Правило неразглашения: поля со флагом `isSecret: true` **никогда** не возвращаются в Renderer со значением `value` — только `{ key, isSecret: true, hasValue: boolean }`.

### 3.2 Хранение конфигов и секретов (Main Process)
- **Конфиги:** `McpConfigStore` (`src/main/services/mcp/McpConfigStore.ts`) пишет `path.join(userDataDir, 'mcp-servers.json')` атомарно (`tmp` + `rename`, `0o600`), по аналогии с `AppStorage.ts` и `SessionStore.ts`.
- **Секреты:** хранятся в существующем `SecretStore` (`secrets.json`, зашифрованном через `safeStorage`) под ключами:
  - `mcp:<serverId>:hdr:<lowercaseHeaderKey>`
  - `mcp:<serverId>:env:<envKey>`
- **Изоляция IPC секретов:** [RendererSecretIpc.ts](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/main/ipc/RendererSecretIpc.ts) остаётся жёстко ограничен `['apiKey', 'tavilyApiKey']` — renderer никогда не имеет доступа к `secrets:get('mcp:...')`. При удалении сервера все связанные `mcp:<serverId>:*` ключи вычищаются из `SecretStore`.
- **Автоклассификация секретов при импорте JSON / сохранении:** заголовки и переменные, чьё имя содержит `authorization`, `token`, `secret`, `key`, `password`, `passwd`, `auth`, `cookie`, `credential`, `bearer`, `pat`, `jwt`, автоматически сохраняются как `isSecret: true`.
- **Валидация входных данных:**
  - Для `http`: разрешены только `https:` и `http:` (без `file:`, `javascript:`, `data:`), с мягким предупреждением в UI для нелокального `http://`.
  - Для `stdio`: непустой `command` без NUL-байтов; разбор строковых аргументов происходит без вызова шелла (`shell: false`), чтобы исключить инъекции через аргументы.

### 3.3 Лёгкий тест-пинг (`McpProbeClient` в `src/main/services/mcp/McpProbeClient.ts`)
- Запускается **только** по явному нажатию кнопки «Проверить» в UI (никогда автоматически при открытии экрана или загрузке приложения).
- Читает секреты из `SecretStore` внутри Main Process, делает один цикл MCP JSON-RPC 2.0 с таймаутом `10s`:
  1. `initialize` (`protocolVersion: '2025-03-26'`) + чтение `mcp-session-id` (для HTTP; поддержка как `application/json`, так и SSE `text/event-stream` ответов).
  2. `notifications/initialized`.
  3. `tools/list` (пагинация по `nextCursor` до безопасного предела в 200 тулов).
- Для `stdio`: запускает дочерний процесс со `shell: false`, принудительно завершает его в `finally` сразу после `tools/list`. На Windows для `.cmd`/`.bat` бинарников (например, `npx`, `uvx`) использует безопасное разрешение `.cmd` исполняемого файла без интерпретации пользовательских аргументов шеллом.
- Результат (статус, `serverInfo`, список тулов) кешируется в `lastTest` внутри `mcp-servers.json`, чтобы при повторном открытии экрана пользователь сразу видел актуальное состояние.

### 3.4 IPC и Preload (`src/main/ipc/McpIpcHandler.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`)
Каналы (все проверяют `requireMainFrame(event)`):
- `mcp:list` -> `Promise<McpStateSnapshot>`
- `mcp:saveServer` -> `Promise<McpServerPublicView>`
- `mcp:toggleServer` -> `Promise<McpServerPublicView>`
- `mcp:deleteServer` -> `Promise<{ ok: boolean }>`
- `mcp:importJson` -> `Promise<{ snapshot: McpStateSnapshot; importedIds: string[]; warnings: string[] }>`
- `mcp:testServer` -> `Promise<McpServerPublicView>`

Также `window.api.workspace.selectFolder` переиспользуется для выбора папки при настройке локального сервера (например, `Filesystem`), без дублирования IPC.

---

## 4. Архитектура Этапов 2–4 (Runtime, Агент, KV-кэш и Безопасность)

Чтобы UI и формат данных Этапа 1 без переделок легли на полноценное подключение агента, закладываются следующие границы:

1. **Пул соединений (`McpRuntimeService`, Этап 2):**
   - Использует `@modelcontextprotocol/sdk` (`Client`, `StdioClientTransport`, `StreamableHTTPClientTransport`, SSE fallback).
   - Подключается **лениво**: включённый сервер не спавнится до тех пор, пока агент реально не запросит его через `tool_search` (или пока в кеше нет дескрипторов).
   - Пул переиспользует открытые соединения между чатами при совпадении хеша конфигурации (без утечки сессионных состояний) и корректно закрывается в `shutdownServices()` в `src/main/index.ts`.

2. **Сохранение KV-кэша и нулевое раздувание `tools[]` (Этап 3):**
   - **Никакой прямой выгрузки всех схем в `ZipplyAgent`:** если подключено 5–10 серверов по 15–30 тулов, их JSON-схемы сожгут тысячи токенов на каждом ходу.
   - В `Zone 1B` ([PromptProviders.ts](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/main/agent/core/PromptProviders.ts), `AvailablePluginsProvider`) передаётся только сверхкороткая 1-строчная сводка включённых серверов (имя + число известных тулов / короткая пометка), оставляя `Zone 1A` (`global_static`) абсолютно неизменной.
   - При наличии >= 1 включённого MCP-сервера `AgentRunService` добавляет в `runAgent` один лёгкий инструмент **`tool_search`** (~120 токенов).
   - `tool_search(query)` выполняет BM25/токенный поиск по каталогу тулов включённых серверов (при первом поиске лениво дозапрашивает `tools/list` у тех серверов, у которых ещё нет свежего снимка), добавляет в текущий `RunAgent` обёртки `ToolBase` **максимум для 5 лучших совпадений** (именем `mcp__<serverSlug>__<toolSlug>`, приведённым к `^[a-zA-Z0-9_-]{1,64}$`), и `AgentRunner.refreshToolDefs()` автоматически подхватывает новые схемы на следующий раунд модели, не ломая `messages[0]`.
   - Встроенный **Schema Sanitizer** очищает внешние JSON Schema от неподдерживаемых ключей (`$schema`, `$id`, избыточные метаданные) и гарантирует валидный root `type: 'object'` под OpenAI / Anthropic / Gemini.
   - Вывод любого MCP-инструмента проходит через `OutputTruncator`, а `image`/`resource` блоки маппятся в `ToolResult.images` / сжатый текст.

3. **Безопасность и подтверждения (`AgentInteractionBroker`, Этап 4):**
   - Используются уже заложенные в [agentEvents.ts](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/shared/agentEvents.ts) типы подтверждений `kind: 'mcp' | 'mcp_connection'` с полями `serverId`, `toolId`, `toolName`.
   - Политика сервера (`ask` / `read_only_auto` / `trust`) управляется отдельно от `accessMode` файловой системы: режим `unrestricted` для локальной папки **не** включает автоматическое выполнение внешних мутирующих MCP-инструментов на серверах со статусом `ask` или `read_only_auto`.
   - Режим `read_only_auto` доверяет без диалога только инструментам с аннотацией `annotations.readOnlyHint === true` и отсутствием `destructiveHint === true`.
   - **Schema-Fingerprint Pinning:** запоминание «всегда разрешать» для конкретного инструмента привязывается к `SHA-256` отпечатку `(serverId, toolName, description, normalizedInputSchema)`. Если удалённый сервер изменил описание или параметры (rug pull), старое разрешение сбрасывается и пользователь снова видит карточку подтверждения.
   - Все тексты описаний и результатов MCP помечаются и обрабатываются моделью строго как недоверенные данные (уже поддерживается правилами `<identity>` в [PromptProviders.ts](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/main/agent/core/PromptProviders.ts)).
