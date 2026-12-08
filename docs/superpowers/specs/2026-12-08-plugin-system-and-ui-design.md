# Архитектура системы встроенных плагинов и редизайн интерфейса «Плагины»

**Дата:** 2026-12-08

**Статус:** На проверке

**Область задачи:** Архитектурная подготовка системы встроенных плагинов поверх существующего MCP-конвейера и полный редизайн экрана `#plugins-workspace`. Реализация конкретных плагинов (например, Telegram) в эту задачу не входит — задача подготавливает готовый фундамент и интерфейс.

---

## 1. Цели и ключевые принципы

1. **Встроенные плагины без отдельных сервисов.** Плагины живут в подпапках `src/main/plugins/<plugin-id>/` внутри основного кода Zipply и не требуют запуска отдельных внешних процессов или HTTP-серверов.
2. **Единый конвейер с MCP.** Для агента, системы безопасности и хранилища секретов встроенный плагин работает и выглядит так же, как MCP-сервер:
   - активируется и попадает в контекст агента только если пользователь его подключил и включил (`enabled: true`);
   - использует ленивую загрузку инструментов через `McpToolSearchTool` и адаптер `McpToolAdapter`;
   - подчиняется политикам доверия (`ask` / `read_only_auto` / `trust`) и `McpTrustStore`;
   - хранит секретные поля (токены, пароли, ключи) в зашифрованном виде через `SecretStore`.
3. **Удобный двухуровневый интерфейс.** Экран `#plugins-workspace` перестраивается с перегруженной одноуровневой ленты на спокойный интерфейс с вкладками **«Мои»** и **«Каталог»**, быстрым поиском, кнопкой **«+ Свой MCP»** и отдельной выдвижной панелью настройки плагина/сервера, строго в стиле `DESIGN.md`.

---

## 2. Архитектура папки плагина и `PluginRegistry`

### 2.1. Структура директории

```text
src/main/plugins/
  PluginRegistry.ts        # Реестр встроенных плагинов (сбор, валидация, публичный каталог)
  index.ts                 # Авто-регистрация подпапок */index.ts
  _template/               # (опционально) шаблон-заготовка для новых плагинов (исключается из реестра)
  <plugin-id>/
    index.ts               # Экспорт ZipplyPluginDefinition
    tools/                 # (опционально) отдельные файлы инструментов
```

### 2.2. Контракт плагина (`src/shared/plugins.ts` и `src/main/plugins/types.ts`)

Публичные типы (доступные и в `main`, и в `renderer`, и в `preload`) выносятся в `src/shared/plugins.ts`:

- **`PluginCategory`**: `'messaging' | 'dev' | 'productivity' | 'data' | 'utilities'`
- **`PluginSettingFieldType`**: `'text' | 'secret' | 'toggle' | 'select' | 'folder'`
- **`PluginSettingField`**:
  ```ts
  export interface PluginSettingField {
    key: string
    label: string
    type: PluginSettingFieldType
    required?: boolean
    placeholder?: string
    hint?: string
    defaultValue?: string | boolean
    options?: Array<{ value: string; label: string }>
  }
  ```
- **`PluginCatalogItem`** (сериализуемое описание для UI, без функций и секретов):
  ```ts
  export interface PluginCatalogItem {
    id: string
    name: string
    description: string
    category: PluginCategory
    icon?: string
    version?: string
    defaultTrustPolicy: McpTrustPolicy
    settingsSchema: PluginSettingField[]
    tools: McpToolSummary[]
  }
  ```

Серверные типы в `src/main/plugins/types.ts`:

- **`PluginExecutionContext`**:
  ```ts
  export interface PluginExecutionContext {
    settings: Record<string, string>
    signal?: AbortSignal
  }
  ```
- **`PluginToolDefinition`**:
  ```ts
  export interface PluginToolDefinition {
    name: string
    title?: string
    description: string
    inputSchema: Record<string, unknown>
    annotations?: McpToolAnnotations
    execute: (
      args: Record<string, unknown>,
      ctx: PluginExecutionContext
    ) => Promise<McpCallToolResult | string>
  }
  ```
- **`PluginTestResult`**:
  ```ts
  export interface PluginTestResult {
    ok: boolean
    serverName?: string
    serverVersion?: string
    error?: string
  }
  ```
- **`ZipplyPluginDefinition`**:
  ```ts
  export interface ZipplyPluginDefinition {
    id: string
    name: string
    description: string
    category: PluginCategory
    icon?: string
    version?: string
    defaultTrustPolicy?: McpTrustPolicy
    settingsSchema: PluginSettingField[]
    tools: PluginToolDefinition[]
    testConnection?: (
      settings: Record<string, string>,
      signal?: AbortSignal
    ) => Promise<PluginTestResult>
  }
  ```

### 2.3. Реестр `PluginRegistry`

- В `src/main/plugins/index.ts` используется авто-обнаружение модулей через `import.meta.glob('./*/index.ts', { eager: true })` (при работе под `electron-vite`), с безопасным fallback на пустой массив в средах без Vite-трансформации (например, в unit-тестах Node CJS, где плагины можно передавать в `new PluginRegistry(plugins)` напрямую).
- Папки, начинающиеся с `_` или `.`, игнорируются.
- При регистрации проверяются:
  - валидность `id` (`^[a-z0-9][a-z0-9-_]{1,48}$`);
  - уникальность `id` (дубликат бросает явную ошибку при старте);
  - уникальность имён инструментов внутри одного плагина.
- Методы `PluginRegistry`:
  - `listCatalog(): PluginCatalogItem[]`
  - `getCatalogItem(pluginId: string): PluginCatalogItem | null`
  - `getPlugin(pluginId: string): ZipplyPluginDefinition | null`
  - `hasPlugin(pluginId: string): boolean`

---

## 3. Интеграция с MCP-конвейером

### 3.1. Расширение `src/shared/mcp.ts`

- `McpTransport` расширяется:
  ```ts
  export type McpTransport = 'http' | 'stdio' | 'builtin'
  ```
- В `McpServerPublicView` и `McpServerUpsertInput` добавляются поля:
  - `pluginId?: string` (обязательно при `transport === 'builtin'`)
  - `settings?: McpKeyValuePublic[]` (в `McpServerPublicView`) и `settings?: McpKeyValueInput[]` (в `McpServerUpsertInput`)
- В `McpStateSnapshot` добавляется `catalog: PluginCatalogItem[]`, чтобы фронтенд получал список установленных инстансов и каталог встроенных плагинов за один вызов `mcp:list`.

### 3.2. `McpConfigStore` (`src/main/services/mcp/McpConfigStore.ts`)

- Конструктор принимает опциональный `PluginRegistry` (по умолчанию пустой для обратной совместимости в тестах).
- Для `transport === 'builtin'`:
  - Проверяется наличие `pluginId` и существование плагина в `PluginRegistry` (при отсутствии плагина в реестре на диске старая запись не падает, а корректно помечается в UI/пробе).
  - Поля настроек (`settings`) сохраняются и шифруются через `SecretStore` по тем же правилам, что `headers` и `env`.
  - Если для `pluginId` в `PluginRegistry` найдена `settingsSchema`, то все поля с `type === 'secret'` принудительно помечаются `isSecret: true`, даже если клиент не передал этот флаг.
  - В `toPublicView()` секретные значения никогда не возвращаются в открытом виде (только `hasValue: true/false`).
- `listPublic()` возвращает `{ servers, catalog: this.pluginRegistry.listCatalog(), storagePath }`.

### 3.3. `McpRuntimeService` (`src/main/services/mcp/McpRuntimeService.ts`)

- Принимает опциональный `PluginRegistry` в `McpRuntimeOptions`.
- **`listToolsForServer(serverId, signal)`**:
  - Если `config.transport === 'builtin'`, достаёт плагин по `config.pluginId` из `PluginRegistry` и сразу преобразует `plugin.tools` в `McpRuntimeToolDescriptor[]` (без запуска дочерних процессов и сетевых подключений).
- **`callTool(serverId, toolName, args, signal)`**:
  - Если `config.transport === 'builtin'`, берёт расшифрованные `config.settings` (плоский `Record<string, string>`), находит инструмент по имени и вызывает `tool.execute(args, { settings, signal })` под общим таймаутом `callTimeoutMs`.
  - Результат нормализуется в `McpCallToolResult` (если `execute` вернул `string`, оборачивается в `{ content: [{ type: 'text', text }], isError: false }`).

### 3.4. `McpProbeClient` и `McpIpcHandler`

- `probeMcpServer(config, pluginRegistry?)`:
  - Для `transport === 'builtin'` проверяет, что плагин зарегистрирован в `PluginRegistry` и все `required`-поля из `settingsSchema` заполнены;
  - Если задана `plugin.testConnection`, вызывает её;
  - Возвращает стандартный `McpLastTestSummary` (`status: 'connected' | 'error'`, `serverName`, `serverVersion`, `toolCount`, `tools`).
- `McpIpcHandler` передаёт `PluginRegistry` в `probeMcpServer`. Отдельных IPC-каналов дублировать не требуется — существующие `mcp:list`, `mcp:saveServer`, `mcp:toggleServer`, `mcp:deleteServer`, `mcp:testServer`, `mcp:importJson` обслуживают как кастомные MCP, так и встроенные плагины.

### 3.5. Агент

- `McpToolSearchTool`, `McpToolAdapter`, `McpTrustStore` и `AgentRunService` работают с `'builtin'` без изменений:
  - включённые плагины отображаются в системной сводке `formatMcpServersPromptSummary`;
  - инструменты плагина лениво активируются при поиске через `McpToolSearchTool`;
  - перед выполнением проверяется `trustPolicy` (`ask` / `read_only_auto` / `trust`) и постоянное разрешение в `McpTrustStore`.

---

## 4. Редизайн интерфейса `#plugins-workspace`

### 4.1. Визуальные правила (`DESIGN.md`)

- Палитра: `#101010` (фон окна), `#171717` (карточки), `#202020` (верхняя плашка, сегментный переключатель, шапка детального вида), `#242424` (поля ввода и поиска).
- Микро-обводки: `box-shadow: inset 0 0 0 0.4px var(--control-outline)` вместо грубых рамок `1px`.
- Анимации: переходы между списком и детальной панелью настройки выполняются через направленный `clip-path: inset(...)` + `@property` + `cubic-bezier(0.36, 0.04, 0.25, 1)`, без «появления из воздуха» за счёт одного `opacity`/`scale`; отключаются при `prefers-reduced-motion: reduce`.
- Адаптивность: корректная работа от широких окон до минимального `320 × 300 px` (при `≤ 629 px` колонка занимает всю доступную ширину, сетка каталога перестраивается в 1 колонку).

### 4.2. Композиция и состояния

1. **Верхняя панель управления (Toolbar):**
   - Сегментный переключатель вкладок:
     - **«Мои»** (со счётчиком активных интеграций)
     - **«Каталог»**
   - Строка живого поиска по названию и описанию.
   - Компактная кнопка **«+ Свой MCP»** для добавления кастомного HTTP/stdio сервера или импорта `mcpServers` JSON.

2. **Вкладка «Мои» (Подключённые плагины и MCP):**
   - Компактные карточки (`#171717`, `0.4px` обводка):
     - слева: иконка, название, тег типа (`Плагин` / `HTTP` / `Команда`) и короткий статус (`Подключено · N тулзов`, `Выключено`, `Ошибка`);
     - справа: тумблер включения/выключения и шеврон перехода к настройкам.
   - Клик по карточке (кроме тумблера) открывает экран детальной настройки.
   - При пустом списке — спокойное пустое состояние с кнопками «Открыть каталог» и «+ Свой MCP».

3. **Вкладка «Каталог»:**
   - Фильтр категорий (`Все`, `Мессенджеры`, `Разработка`, `Продуктивность`, `Данные`, `Утилиты`, `MCP`).
   - Сетка карточек (`2` колонки на десктопе, `1` колонка на `≤ 629 px`):
     - иконка, название, бейдж (`Плагин` или `MCP`), краткое описание;
     - отметка «Подключён», если плагин/пресет уже добавлен, либо кнопка «Подключить» (открывает экран детальной настройки с предзаполненной схемой).
   - Объединяет встроенные плагины из `PluginRegistry` и встроенные MCP-пресеты (`MCP_PRESETS`).

4. **Экран детальной настройки (Detail View):**
   - Выдвигается поверх/вместо списка с кнопкой `← Назад`.
   - **Шапка:** иконка, название, описание, тумблер включения (для уже добавленных).
   - **Параметры:**
     - для `transport: 'builtin'` — форма динамически строится по `settingsSchema` (текстовые поля, секретные поля с маскировкой и кнопкой очистки, переключатели, селекты, выбор папки через `window.api.selectFolder`);
     - для кастомного MCP (`http` / `stdio`) — сегмент режима `URL` / `Команда` / `Импорт JSON` и соответствующие поля (с поддержкой Bearer/заголовков/env).
   - **Политика доверия (`trustPolicy`):** сегмент `Спрашивать` / `Чтение само` / `Доверие` с поясняющей подсказкой.
   - **Проверка и инструменты:** кнопка «Проверить подключение» со статусом и раскрываемый список инструментов (`tools` с бейджем `read-only`).
   - **Действия:** кнопка «Сохранить» / «Подключить» и кнопка удаления в два клика (`Удалить` → `Подтвердить`).

---

## 5. План верификации

1. Новые unit-тесты для `PluginRegistry` (`tests/plugin-registry.test.cjs`):
   - регистрация валидных плагинов, защита от дубликатов ID и невалидных имён;
   - генерация `PluginCatalogItem` без утечки обработчиков `execute` и `testConnection`.
2. Расширение тестов MCP (`tests/mcp-config-and-import.test.cjs`, `tests/mcp-runtime-service.test.cjs`, `tests/mcp-probe-client.test.cjs`):
   - шифрование секретных полей `'builtin'`-плагина через `SecretStore` и маскировка в `toPublicView`;
   - перечисление и вызов инструментов `'builtin'`-плагина через `McpRuntimeService`;
   - проверка подключения `'builtin'`-плагина через `probeMcpServer`.
3. Обновление тестов UI (`tests/mcp-plugins-ui.test.cjs`):
   - переключение вкладок «Мои» / «Каталог», фильтрация по категориям и поиску;
   - открытие детального вида для `'builtin'`-плагина, генерация полей из `settingsSchema`, сохранение и удаление;
   - добавление кастомного MCP и импорт JSON в новом UI.
4. Полная проверка сборки и типов: `npm run typecheck`, `npm run build` и прогон тестового набора.
