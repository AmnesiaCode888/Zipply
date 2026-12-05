# Дизайн: создание проектов и улучшенная векторизация

**Дата:** 2026-12-04  
**Статус:** Утверждено пользователем

---

## 1. Цель и границы задачи

Улучшить сценарий создания проектов и сделать векторизацию контекста кода (`CodeContextService`) прозрачной, надёжной, учитывающейся в настройках данных и адаптированной для уже готовых проектов.

### Границы (Scope)
- **Создание проекта (`projects.ts`, `WorkspaceIpcHandler.ts`, `PlatformPaths.ts`):**
  - При нажатии «Новый проект» открывается компактная выдвижная панель (анимация `clip-path` + сдвиг по [DESIGN.md](../../../DESIGN.md)) с выбором:
    1. Создать новый проект прямо в панели: обязательное «Название проекта» + необязательный «Путь расположения» (с кнопкой выбора родительской папки и живым предпросмотром итогового пути). По умолчанию используется `~/Zipply/projects/<slug>` (`~/.local/share/zipply/projects/<slug>` на Linux).
    2. «Выбрать существующую папку…» — вызов диалога `workspace:selectFolder` (или ввод существующего пути в автономном браузерном режиме).
- **Движок векторизации (`CodeContextService`, `EmbeddingProvider`, `WorkspaceContextDb`, `AgentRunService`):**
  - Дефолт `embeddingMode`: `'api'` вместо `'auto'`, без тихого фолбэка на основную чат-модель в `EmbeddingProvider` / `ChatService.embed`.
  - Явная диагностика ошибок/отсутствия ключа или модели (`vectorState: 'error'`, `lastError`) с сохранением работоспособности локального BM25 и графа.
  - Инкрементальная батчевая векторизация с сохранением каждого батча в `WorkspaceContextDb`, паузой/отменой/возобновлением через `AbortController`.
  - Отслеживание `workspace_path`, `embedding_model`, `embedding_dim`, `vectorization_skipped`, `vectorization_confirmed` в таблице `meta`. Автоматическая до-векторизация чанков с `embedding IS NULL` и пересчёт при смене `embeddingModel`.
  - Потоковые события прогресса (`vectorState`, `phaseLabel`, `processedFiles`, `totalFiles`, `embeddedChunkCount`, `pendingEmbeddingCount`, `dbSizeBytes`, `estimatedTotalBytes`) и защита от случайного расхода API на крупных готовых проектах (`> 800` не векторизованных чанков или `> 50 МБ` оценочного индекса → `awaiting_confirmation` с оценкой в МБ/ГБ).
  - Регистрация инструментов контекста в `AgentRunService` сразу при включённом движке, даже если индексация только запускается.
- **Отображение прогресса и размера в UI (`codeContextStore.ts`, `projects.ts`, `vectorizationBanner.ts`, `composer.ts`):**
  - Автоматическая проверка/запуск индексации при выборе или создании проекта, переключении на чат проекта и после сохранения настроек роутера.
  - Индикатор состояния на строке проекта в сайдбаре, компактная живая плашка прогресса под верхней пилюлей статуса чата и детали в поповере «Контекст» с отображением объёма в Б/КБ/МБ/ГБ и управлением (Векторизовать / Только BM25 / Пауза / Продолжить / Отмена / Повторить).
- **Учёт в «Система и данные» (`settings-dialog.ts`, `settingsService.ts`, `CodeContextIpcHandler.ts`):**
  - Подсчёт реального объёма всех баз `<userData>/context-index/*.db` с привязкой к проектам (`getStorageStats`), включение его в общий счётчик хранилища, отдельная строка «Векторные индексы» с форматом до ГБ и кнопкой очистки.

---

## 2. Ключевые контракты данных

### 2.1. `src/shared/codeContext.ts`
- `DEFAULT_CODE_CONTEXT_SETTINGS.embeddingMode = 'api'`.
- `VectorizationState`: `'idle' | 'scanning' | 'chunking' | 'vectorizing' | 'awaiting_confirmation' | 'paused' | 'ready' | 'bm25_only' | 'error'`.
- `CodeContextIndexStatus` расширяется полями:
  - `vectorState: VectorizationState`
  - `phaseLabel?: string`
  - `totalFiles?: number`
  - `processedFiles?: number`
  - `pendingEmbeddingCount: number`
  - `embeddingModel?: string`
  - `embeddingDim?: number`
  - `dbSizeBytes: number`
  - `estimatedTotalBytes: number`
  - `canResume?: boolean`
- `CodeContextStorageStats`:
  - `totalBytes: number`
  - `workspaceCount: number`
  - `workspaces: Array<{ dbFileName: string; workspacePath: string | null; projectName: string; sizeBytes: number; chunkCount: number; embeddedChunkCount: number; lastIndexedAt: number | null }>`
- Единый форматтер `formatByteSize(bytes: number): string` с поддержкой `Б`, `КБ`, `МБ`, `ГБ`.

### 2.2. IPC-каналы
- **Workspace:**
  - `workspace:defaultProjectsDir` (sync) -> `string`
  - `workspace:createProject` (`{ name, parentPath? }`) -> `{ success: boolean; folderPath?: string; name?: string; error?: string }`
- **CodeContext:**
  - `codeContext:activateWorkspace` (`workspacePath`) -> `CodeContextIndexStatus`
  - `codeContext:startVectorization` (`workspacePath`) -> `CodeContextIndexStatus`
  - `codeContext:pauseVectorization` (`workspacePath`) -> `CodeContextIndexStatus`
  - `codeContext:cancelVectorization` (`workspacePath`) -> `CodeContextIndexStatus`
  - `codeContext:skipVectorization` (`workspacePath`) -> `CodeContextIndexStatus`
  - `codeContext:getStorageStats` -> `CodeContextStorageStats`

---

## 3. Архитектура потоков

1. **Выбор / добавление существующего проекта:**
   - Renderer вызывает `codeContext.activateWorkspace(folderPath)` (один дедуплицированный вызов на смену активной папки).
   - Main открывает `WorkspaceContextDb`, проверяет `embedding_model` в `meta`, при смене модели очищает старые векторы.
   - Если проект ещё не проиндексирован (`lastIndexedAt === null` и 0 чанков) или есть изменения — запускается `scanning` → `chunking` → `graph`.
   - Далее проверяются чанки с `embedding IS NULL`:
     - При `embeddingMode === 'bm25-only'` или `vectorization_skipped === 'true'` → `ready` + `vectorState = 'bm25_only'`.
     - При отсутствии ключа/модели → в `'api'` режиме `vectorState = 'error'` с понятной причиной, в `'auto'` — `bm25_only`.
     - Если объём/число чанков превышает порог (`800` чанков или `50 МБ` оценочного размера) и нет `vectorization_confirmed` → `vectorState = 'awaiting_confirmation'`, передаётся `estimatedTotalBytes`.
     - Иначе сразу стартует батчевая векторизация (`vectorState = 'vectorizing'`) с сохранением каждого батча и эмиттером прогресса в UI.
2. **Пауза / отмена / ошибка / перезапуск:**
   - Уже сохранённые батчи остаются в SQLite; при возобновлении (`startVectorization` или повторной активации) обрабатываются только оставшиеся `embedding IS NULL`.
3. **Настройки данных:**
   - `getStorageStats()` читает размер всех `.db` в `context-index/` и метаданные проектов (из живых `runtimes` или временного открытия закрытых `.db`), возвращая точный суммарный размер и разбивку.
   - `settings-dialog.ts` складывает `appStorage` + `codeContext.getStorageStats().totalBytes`, обновляет индикаторы при открытии вкладки и при событиях `codeContext:onStatusChanged`.
