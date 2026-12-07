# MCP Integration and Plugins UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Добавить в Zipply полноценную систему MCP (Model Context Protocol) поэтапно: сначала — максимально лёгкий user-friendly раздел «Плагины · MCP» (`#plugins-workspace`) с безопасным хранением конфигов/секретов и ручной проверкой серверов (Этап 1), затем — пул соединений и интеграцию с агентом без срыва KV-кэша (Этапы 2–4).

**Architecture:** В Этапе 1 Main Process управляет `mcp-servers.json` в `userData` (`McpConfigStore`), шифрованными секретами через `SecretStore` (`safeStorage`, ключи `mcp:<id>:hdr:*` и `mcp:<id>:env:*` без доступа из renderer через `RendererSecretIpc`), парсером стандартного `mcpServers` JSON и one-shot JSON-RPC тестом (`McpProbeClient`). На этапах 2–4 поверх того же хранилища подключается `McpRuntimeService` (`@modelcontextprotocol/sdk`), ленивый мета-инструмент `tool_search` (BM25 + инъекция <= 5 схем через `AgentRunner.refreshToolDefs()`), краткая сводка серверов в `AvailablePluginsProvider` (`Zone 1B`) и политика подтверждений `mcp` / `mcp_connection` с SHA-256 pinning схем.

**Tech Stack:** Electron 33, TypeScript, Vite/electron-vite, Node test runner (`node --test`), `esbuild`, `playwright-core`, OS `safeStorage`, встроенный `fetch` / `node:child_process`, в Этапе 2 добавляется `@modelcontextprotocol/sdk`.

**Spec:** [2026-12-07-mcp-integration-and-plugins-ui-design.md](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/docs/superpowers/specs/2026-12-07-mcp-integration-and-plugins-ui-design.md)

## Global Constraints

- Все цвета, радиусы, `0.4px` микро-обводки (`--control-outline`), направленные `clip-path` + `@property` анимации (без `scale` для панелей), `prefers-reduced-motion` и адаптивность до `320 × 300 px` следуют [DESIGN.md](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/DESIGN.md).
- Конфиги MCP лежат в `userData/mcp-servers.json`; секретные заголовки/токены/`env` шифруются только через `SecretStore` и **никогда** не возвращаются в Renderer после сохранения (`hasValue: true` вместо raw-значения).
- [RendererSecretIpc.ts](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/src/main/ipc/RendererSecretIpc.ts) не расширяет доступ к `mcp:*` ключам; все MCP IPC каналы вызывают `requireMainFrame(event)`.
- Запуск команд `stdio` происходит строго с `shell: false`, без шелл-интерполяции аргументов; HTTP-транспорт принимает только `http:` и `https:`.
- Подключение к агенту (Этап 3) не выгружает сырые схемы всех MCP-тулов в `messages[0]` или базовый `tools[]`; используется только `Zone 1B` сводка и отложенный `tool_search`.

---

## Этап 1: Раздел «Плагины · MCP», хранение, секреты, парсер JSON и тест-пинг

### Task 1: Shared-контракты, валидатор, парсер `mcpServers` JSON и пресеты

**Files:**
- Create: `src/shared/mcp.ts`
- Test: `tests/mcp-config-and-import.test.cjs`

**Interfaces:**
- Produces in `src/shared/mcp.ts`:
  - `McpTransport = 'http' | 'stdio'`
  - `McpTrustPolicy = 'ask' | 'read_only_auto' | 'trust'`
  - `McpProbeStatus = 'idle' | 'checking' | 'connected' | 'error'`
  - `McpToolSummary`, `McpKeyValuePublic`, `McpKeyValueInput`, `McpLastTestSummary`
  - `McpServerPublicView`, `McpServerUpsertInput`, `McpStateSnapshot`, `McpImportParseResult`, `McpPresetTemplate`
  - `MCP_PRESETS`, `isLikelySecretKey(key)`, `deriveMcpServerName(input)`, `splitCommandLineArgs(rawLine)`, `parseMcpServersJson(rawJson)`

- [ ] **Step 1: Write failing tests for shared MCP parsers & validators**
  - Тесты в `tests/mcp-config-and-import.test.cjs`:
    - парсинг `{ mcpServers: { context7: { url: "https://mcp.context7.com/mcp", headers: { Authorization: "Bearer secret" } }, fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."], env: { API_TOKEN: "tok" } } } }`;
    - парсинг VS Code формата `{ servers: { ... } }` и одиночного объекта без обёртки;
    - авто-детекция секретных ключей (`Authorization`, `X-API-Key`, `GITHUB_TOKEN`, `DB_PASSWORD`, но не `NODE_ENV` или `Accept`);
    - `splitCommandLineArgs` с одинарными/двойными кавычками и пробелами в путях Windows (`"C:\\My Docs\\bin.exe" --flag "hello world"`);
    - отклонение опасных URL (`file:///...`, `javascript:...`, пустая команда).
- [ ] **Step 2: Run test to verify it fails**
  - Run: `node --test tests/mcp-config-and-import.test.cjs` -> Expected: FAIL (`Cannot resolve ./src/shared/mcp.ts`).
- [ ] **Step 3: Implement `src/shared/mcp.ts`**
  - Полные типы контракта, безопасные нормализаторы URL/команд/имён, `splitCommandLineArgs`, `parseMcpServersJson`, `deriveMcpServerName`, `MCP_PRESETS` (`Context7`, `Filesystem`, `GitHub`, `PostgreSQL`), `isLikelySecretKey`.
- [ ] **Step 4: Run test to verify it passes**
  - Run: `node --test tests/mcp-config-and-import.test.cjs` -> Expected: PASS.

---

### Task 2: `McpConfigStore` (атомарное хранение в `userData` + `SecretStore`)

**Files:**
- Create: `src/main/services/mcp/McpConfigStore.ts`
- Test: `tests/mcp-config-and-import.test.cjs`

**Interfaces:**
- Consumes: `SecretStore` (`get(key)`, `set(key, value)`), `src/shared/mcp.ts`
- Produces: `McpConfigStore` с методами:
  - `listPublic(): McpStateSnapshot`
  - `getPublic(id: string): McpServerPublicView | null`
  - `getResolved(id: string): McpServerResolvedConfig | null` (для Main Process probe/runtime)
  - `upsertServer(input: McpServerUpsertInput): McpServerPublicView`
  - `setEnabled(id: string, enabled: boolean): McpServerPublicView`
  - `deleteServer(id: string): boolean`
  - `importJson(rawJson: string): { snapshot: McpStateSnapshot; importedIds: string[]; warnings: string[] }`
  - `recordTestResult(id: string, result: McpLastTestSummary): McpServerPublicView`

- [ ] **Step 1: Add failing store tests to `tests/mcp-config-and-import.test.cjs`**
  - Проверить сохранение секретных заголовков и `env` строго в mock-`SecretStore` (`mcp:<id>:hdr:...`, `mcp:<id>:env:...`), отсутствие сырых секретов в `mcp-servers.json` на диске и в `listPublic()`.
  - Проверить обновление сервера без перезаписи уже сохранённого секрета, если UI передал `{ key: 'Authorization', isSecret: true, value: undefined }`, и очистку при `clearSecret: true`.
  - Проверить удаление всех секретов из `SecretStore` при `deleteServer(id)`.
- [ ] **Step 2: Run test to verify failure** -> `node --test tests/mcp-config-and-import.test.cjs`.
- [ ] **Step 3: Implement `McpConfigStore.ts`**
  - Атомарная запись `${file}.${process.pid}.tmp` -> `fs.renameSync` с mode `0o600`, стабильный `id` (slug + суффикс при коллизиях), очистка старых секретных ключей при редактировании/удалении, нормализация URL и `stdio` параметров.
- [ ] **Step 4: Run test to verify it passes** -> `node --test tests/mcp-config-and-import.test.cjs`.

---

### Task 3: `McpProbeClient` (лёгкий one-shot тест-пинг `initialize` + `tools/list`)

**Files:**
- Create: `src/main/services/mcp/McpProbeClient.ts`
- Test: `tests/mcp-probe-client.test.cjs`

**Interfaces:**
- Consumes: `McpServerResolvedConfig` from `McpConfigStore.ts`, `node:http`/`fetch`, `node:child_process.spawn`
- Produces: `probeMcpServer(config: McpServerResolvedConfig, timeoutMs?: number): Promise<McpLastTestSummary>`

- [ ] **Step 1: Write failing tests in `tests/mcp-probe-client.test.cjs`**
  - Локальный HTTP stub (поддержка `application/json` и `text/event-stream`, заголовка `Authorization`, `mcp-session-id` и пагинации `nextCursor` в `tools/list`).
  - Негативные HTTP-тесты (`401 Unauthorized` -> понятное сообщение об ошибке; таймаут).
  - Локальный Stdio stub (`node -e` mock JSON-RPC MCP-сервера): проверяет чтение `tools/list` и убеждается, что процесс завершён после проверки.
- [ ] **Step 2: Run test to verify failure** -> `node --test tests/mcp-probe-client.test.cjs`.
- [ ] **Step 3: Implement `McpProbeClient.ts`**
  - Строго `shell: false`; на Windows для `.cmd`/`.bat` или bare `npx`/`uvx` аккуратный resolve пути исполняемого файла (без шелл-интерполяции аргументов: при запуске `.cmd` на Windows Node 20 требует осторожности с `EINVAL` при `shell: false`, поэтому используем `comspec` только в случае `.cmd`/`.bat` с экранированным `/d /s /c` по проверенному белому списку либо прямой `.exe`/`.js` spawn; каждый аргумент валидируется на отсутствие `\r`/`\n`/`\0`).
  - Парсинг SSE (`event:` / `data:`) и обычного JSON ответа для `initialize` и `tools/list`.
  - Таймаут по умолчанию `10_000` ms, жёсткое завершение дочернего процесса в `finally`.
- [ ] **Step 4: Run test to verify it passes** -> `node --test tests/mcp-probe-client.test.cjs`.

---

### Task 4: IPC и Preload API (`mcp:*` каналы)

**Files:**
- Create: `src/main/ipc/McpIpcHandler.ts`
- Modify: `src/main/index.ts`
- Modify: `src/preload/index.ts`
- Modify: `src/preload/index.d.ts`
- Test: `tests/mcp-config-and-import.test.cjs`

- [ ] **Step 1: Add IPC security & contract test**
  - Тест: `McpIpcHandler` отклоняет не-`mainFrame` вызовы и пробрасывает `list`, `saveServer`, `toggleServer`, `deleteServer`, `importJson`, `testServer`.
- [ ] **Step 2: Implement `McpIpcHandler.ts`**
  - Регистрация `mcp:list`, `mcp:saveServer`, `mcp:toggleServer`, `mcp:deleteServer`, `mcp:importJson`, `mcp:testServer` через `requireMainFrame(event)`.
- [ ] **Step 3: Wire `McpConfigStore` and `McpIpcHandler` in `src/main/index.ts`**
  - Инициализация в `app.whenReady()` сразу после `secrets` и до создания окна.
- [ ] **Step 4: Expose `window.api.mcp` in `src/preload/index.ts` and `src/preload/index.d.ts`**
  - `list`, `saveServer`, `toggleServer`, `deleteServer`, `importJson`, `testServer`.
- [ ] **Step 5: Verify** -> `npm run typecheck:node` + `node --test tests/mcp-config-and-import.test.cjs tests/mcp-probe-client.test.cjs tests/renderer-secret-ipc.test.cjs`.

---

### Task 5: Разблокировка 3-й кнопки, `AppSection = 'plugins'` и лёгкий UI `#plugins-workspace`

**Files:**
- Modify: `src/shared/tray.ts`
- Modify: `src/main/services/TrayCoordinator.ts`
- Modify: `src/renderer/src/voice/voice-types.ts`
- Modify: `src/renderer/index.html`
- Modify: `src/renderer/src/section-switcher.ts`
- Modify: `src/renderer/src/window-layout.ts`
- Modify: `src/renderer/src/assets/window.css`
- Modify: `src/renderer/src/assets/sidebar.css`
- Create: `src/renderer/src/assets/plugins-workspace.css`
- Create: `src/renderer/src/services/mcpService.ts`
- Create: `src/renderer/src/plugins/plugins-view.ts`
- Test: `tests/mcp-plugins-ui.test.cjs` + Playwright E2E test в `tests/e2e/demo-renderer.test.cjs`

- [ ] **Step 1: Write failing UI logic & layout tests (`tests/mcp-plugins-ui.test.cjs`)**
  - Проверка переключения секции `workspace` -> `plugins` -> `workspace` (через `sidebar-plugins`, кнопку закрытия и `Esc`).
  - Проверка UI сценариев: empty state с пресетами, создание HTTP сервера с Bearer-токеном (и отображение маски `Токен сохранён`), создание локального сервера вводом одной строки `npx -y ...`, импорт `mcpServers` JSON с превью, toggle вкл/выкл, проверка (`Проверить`) и раскрытие списка тулов, двухкликовое удаление (`Удалить` -> `Удалить?`).
  - Проверка demo-fallback в `mcpService.ts` без Electron IPC (`appStorage`, хранящий демо-серверы без утечки секретов).
- [ ] **Step 2: Update `AppSection` & tray & switcher & HTML/CSS integration**
  - Обновить `AppSection` в `voice-types.ts`, `shared/tray.ts`, `TrayCoordinator.ts` (`'workspace' | 'voice' | 'settings' | 'plugins'`).
  - В `src/renderer/index.html` активировать `#sidebar-plugins` (`disabled` убран, `aria-controls="plugins-workspace"`, `aria-pressed="false"`), подключить `./src/assets/plugins-workspace.css` и добавить `<section class="plugins-workspace" id="plugins-workspace" ... hidden inert></section>`.
  - Обновить `section-switcher.ts` и `window-layout.ts` (ленивый `import('./plugins/plugins-view')`, переключение на `plugins`, восстановление `savedPanels` при выходе, обновление `syncCollapsedControls`, `setWorkspaceViewsVisible`).
  - Обновить `window.css` и `sidebar.css`, включив `[data-section='plugins']` во все правила полноэкранных секций без правой/левой панели.
- [ ] **Step 3: Implement `mcpService.ts`, `plugins-view.ts`, and `plugins-workspace.css` per `DESIGN.md`**
  - Токены поверхности `#101010` / `#171717` / `#202020`, `0.4px` микро-обводки (`--control-outline`), выдвижная карточка редактора `#plugins-mcp-editor` с направленным `clip-path: inset(...)` + `@property --plugins-editor-offset`, без `scale`-переходов, с поддержкой `prefers-reduced-motion` и ширины до `320 × 300 px`.
  - Внутренний переключатель формы `Форма` / `Вставить JSON`, переключатель `Удалённый (URL)` / `Локальный (команда)`, пресеты быстрого старта (`Context7`, `Filesystem`, `GitHub`, `PostgreSQL`), скрытые дополнительные поля (аргументы/cwd/env под компактным тогглом), карточки серверов со свитчами, статусом, проверкой и списком тулов.
- [ ] **Step 4: Update `DESIGN.md` and run full verification**
  - Обновить описание раздела «Плагины» в [DESIGN.md](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/DESIGN.md).
  - Добавить Playwright E2E проверку открытия `#plugins-workspace`, пресета, добавления/редактирования и мобильной вёрстки в `tests/e2e/demo-renderer.test.cjs`.
  - Запустить `npm run typecheck`, `electron-vite build`, профильные тесты и E2E (`tests/e2e/demo-renderer.test.cjs`).

---

## Этап 2: Полноценный MCP Runtime (`@modelcontextprotocol/sdk`)

### Task 6: Установка `@modelcontextprotocol/sdk` и создание `McpRuntimeService`

**Files:**
- Modify: `package.json`
- Create: `src/main/agent/mcp/McpRuntimeService.ts`
- Modify: `src/main/index.ts` (вызов `mcpRuntime.disposeAll()` внутри `shutdownServices`)
- Test: `tests/mcp-runtime-service.test.cjs`

- [ ] Установить `@modelcontextprotocol/sdk` в `dependencies` и убедиться, что `electron-vite build` чисто собирает main bundle.
- [ ] Реализовать ленивое подключение (`getOrConnect(serverId)`), пул по хешу конфигурации (`configFingerprint`), транспортную логику:
  - `StdioClientTransport` (с корректным завершением дерева процессов на Windows/Linux/macOS);
  - `StreamableHTTPClientTransport` с fallback на `SSEClientTransport` (при 404/405).
- [ ] Подписаться на `notifications/tools/list_changed`, обновлять кэш тулов сервера в памяти и `McpConfigStore`, переиспользовать `McpRuntimeService.probeServer(id)` в `McpIpcHandler` вместо временного клиента при желании (сохраняя лёгкую деградацию при ошибке).

---

## Этап 3: Подключение к агенту, `tool_search` и защита KV-кэша

### Task 7: Сводка серверов в `Zone 1B` и мета-тул `tool_search`

**Files:**
- Modify: `src/main/agent/core/AgentBase.ts` (опциональный `mcpServersSummary` в `AgentContext`)
- Modify: `src/main/agent/core/PromptProviders.ts` (реализация `AvailablePluginsProvider` в `Zone 1B`)
- Create: `src/main/agent/mcp/McpSchemaSanitizer.ts`
- Create: `src/main/agent/mcp/McpToolSearch.ts`
- Create: `src/main/agent/mcp/McpToolAdapter.ts`
- Modify: `src/main/services/AgentRunService.ts`
- Test: `tests/mcp-tool-search.test.cjs`, `tests/request-optimization.test.cjs`

- [ ] `AvailablePluginsProvider` (`Zone 1B`) рендерит компактный блок `<mcp_servers>` (макс. ~1 строка на включённый сервер: имя, транспорт, число известных тулов) только когда включён >= 1 сервер; `Zone 1A` не меняется.
- [ ] `McpSchemaSanitizer`: удаляет `$schema`, `$id`, длинные примеры, нормализует `properties`/`type: 'object'` и приводит имена к `mcp__<serverSlug>__<toolSlug>` (`^[a-zA-Z0-9_-]{1,64}$` с гарантированной уникальностью) под OpenAI Strict / Responses API / Anthropic / Gemini.
- [ ] `McpToolSearch` (`tool_search(query)`): при наличии включённых MCP-серверов добавляется в `AgentRunService`; по запросу лениво дозапрашивает `tools/list` у некэшированных включённых серверов с ограниченной конкурентностью (`<= 3`), делает BM25/токенное ранжирование и через `RunAgent.addTool(...)` динамически регистрирует **не более 5** найденных MCP-тулов. `AgentRunner.refreshToolDefs()` автоматически отдаёт новые схемы модели на следующий раунд без изменения `messages[0]`.
- [ ] `McpToolAdapter`: пропускает текстовые ответы тулов через `OutputTruncator`, маппит `image` content в `ToolResult.images`, гарантирует `isSubagent` изоляцию (по умолчанию MCP не выдаётся сабагентам, кроме явно read-only разрешённых).

---

## Этап 4: Политика безопасности, SHA-256 pinning, OAuth и экосистема «Плагины»

### Task 8: Подтверждения, schema-fingerprint pinning и OAuth/Registry

**Files:**
- Create: `src/main/agent/mcp/McpTrustStore.ts`
- Modify: `src/main/agent/core/ToolExecutor.ts`
- Modify: `src/renderer/src/chat-live.ts` (детали `mcp` / `mcp_connection` в `createApprovalCard`)
- Create: `src/main/agent/mcp/McpOAuthClient.ts` (следующий шаг для серверов с OAuth 2.1)
- Test: `tests/mcp-trust-policy.test.cjs`

- [ ] `McpToolAdapter.getApprovalRequest()` возвращает `{ kind: 'mcp', serverId, toolId, toolName, command, details }` с полной изоляцией от `accessMode === 'unrestricted'` для локальных файлов.
- [ ] `McpTrustStore` хранит `SHA-256(serverId + toolName + description + canonicalInputSchema)` при выборе «Запомнить инструмент»; при любом изменении описания/схемы (anti-rug-pull) trust сбрасывается и запрашивается снова.
- [ ] В будущих версиях поверх `#plugins-workspace` добавляются вкладки/фильтры для: OAuth-подключения удалённых MCP, read-only поиска по официальному MCP Registry, MCP `prompts` (`/` в композере), MCP `resources` (`@` в композере) и пользовательских плагинов/навыков.
