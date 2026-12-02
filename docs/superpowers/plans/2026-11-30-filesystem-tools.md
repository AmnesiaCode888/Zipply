# Подсистема инструментов файловой системы и интеграция в интерфейс — План реализации

**Goal:** Реализовать 8 инструментов файловой системы (`read_file`, `write_file`, `edit_file`, `list_dir`, `find_files`, `grep_files`, `delete_file`, `move_file`) с общим слоем надёжности и безопасности в `src/main/agent/tools/fs/`, подключить их к `ZipplyAgent` и `PromptProviders`, а также интегрировать inline-diff (`+N/-M`), диагностику и карточку подтверждения `approval_request` в ленту чата.

**Architecture:** Чистые переиспользуемые модули в `src/main/agent/tools/fs/` (`hashline.ts`, `fuzzyEdit.ts`, `diffBuilder.ts`, `fsShared.ts`, `searchEngine.ts`) инкапсулируют контентные якоря строк, каскадное нечёткое сопоставление, расчёт diff, защиту от устаревших чтений (`assertFileNotStale`), атомарную запись (`writeFileAtomic`), разбор офисных/PDF/notebook документов и быструю диагностику (`diagnoseWorkspaceFile`). Каждый инструмент в `src/main/agent/tools/` наследуется от `ToolBase` и интегрируется с `ToolExecutor`, `AgentRunner`, `RunJournal`, `WorkspaceChangesService` и `VerificationTracker`. В рендерере `chat-timeline.ts`, `chat-live.ts`, `chatPersistence.ts` и `chat.css` добавляют отображение `+N/-M`, раскрывающийся inline-diff и интерактивную карточку `approval_request`.

**Tech Stack:** TypeScript, Node `fs/promises`, `diff` (`structuredPatch`), `picomatch`, `ignore`, `pdf-parse`, `mammoth`, `exceljs`, Electron IPC, `esbuild` + `node --test`, `playwright-core`.

**Spec:** [2026-11-30-filesystem-tools-design.md](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/docs/superpowers/specs/2026-11-30-filesystem-tools-design.md)

## Global Constraints

- Все single-path файловые тулы принимают основной путь в параметре `path` (совместимость с `ToolExecutor` при подтверждённом внешнем доступе); `move_file` использует `source` и `destination` с `getTargetPaths` на оба пути.
- Никаких дублирующих реализаций stale-check, atomic-write или обхода проекта — переиспользуются функции из `src/main/services/pathUtils.ts`, `src/main/services/WorkspaceFiles.ts` и `src/main/services/DocumentUploads.ts`.
- Дизайн UI строго следует `DESIGN.md`: тёмные поверхности (`#171717`, `#202020`, `#242424`), тонкие обводки `#303030`, скруглённые кнопки без обводок, акцент `--accent`, поддержка `prefers-reduced-motion`.
- Проверка после изменений: `npm test`, `npm run typecheck`, `npm run test:e2e`.

---

### Task 1: Общие модули `hashline.ts`, `fuzzyEdit.ts`, `diffBuilder.ts`

**Files:**
- Create: `src/main/agent/tools/fs/hashline.ts`
- Create: `src/main/agent/tools/fs/fuzzyEdit.ts`
- Create: `src/main/agent/tools/fs/diffBuilder.ts`
- Test: `tests/fs-tools-core.test.cjs`

**Interfaces:**
- `hashline.ts`:
  - `computeLineHashTag(line: string): string`
  - `formatHashlinedLines(lines: readonly string[], startLine?: number): string[]`
  - `parseLineAnchor(anchor: string): { line: number; tag: string } | null`
  - `applyAnchorEdits(lines: string[], edits: readonly AnchorEditInput[]): { ok: true; lines: string[]; applied: number } | { ok: false; error: string }`
- `fuzzyEdit.ts`:
  - `applyStringEdits(content: string, edits: readonly StringEditInput[]): { ok: true; content: string; replacements: number; strategies: string[] } | { ok: false; error: string }`
- `diffBuilder.ts`:
  - `buildFileDiff(displayPath: string, before: string, after: string): { unifiedDiff: string; summary: DiffUiPayload }`

- [ ] Step 1: Написать модульные тесты `tests/fs-tools-core.test.cjs` на `hashline`, `fuzzyEdit` и `diffBuilder`.
- [ ] Step 2: Запустить `node --test tests/fs-tools-core.test.cjs` и убедиться в ожидаемом падении.
- [ ] Step 3: Реализовать `hashline.ts`, `fuzzyEdit.ts`, `diffBuilder.ts`.
- [ ] Step 4: Запустить `node --test tests/fs-tools-core.test.cjs` и убедиться в прохождении всех кейсов.

---

### Task 2: Общие модули `fsShared.ts` и `searchEngine.ts` + поддержка внешних изображений

**Files:**
- Modify: `src/main/services/DocumentUploads.ts` (выделить и экспортировать `extractDocumentBytes(ext: string, bytes: Buffer): Promise<string>`)
- Modify: `src/main/agent/core/AttachmentResolver.ts` (обобщить `registerGeneratedPng` -> `registerGeneratedImage(map, buffer, mime = 'image/png')` с сохранением алиаса `registerGeneratedPng`)
- Create: `src/main/agent/tools/fs/fsShared.ts`
- Create: `src/main/agent/tools/fs/searchEngine.ts`
- Test: `tests/fs-tools-core.test.cjs` (дополнить тестами декодирования документов, `.ipynb`, CRLF/BOM, подсказок при `ENOENT`, `listDirectoryTree`, `findWorkspaceFiles`, `grepWorkspaceFiles`)

- [ ] Step 1: Добавить в `tests/fs-tools-core.test.cjs` тесты для `fsShared` и `searchEngine`.
- [ ] Step 2: Экспортировать `extractDocumentBytes` из `DocumentUploads.ts` и `registerGeneratedImage` в `AttachmentResolver.ts`.
- [ ] Step 3: Реализовать `fsShared.ts` и `searchEngine.ts`.
- [ ] Step 4: Запустить `node --test tests/fs-tools-core.test.cjs` и `npm run typecheck:node`.

---

### Task 3: Реализация 8 файловых инструментов, регистрация в `ZipplyAgent` и обновление `PromptProviders`

**Files:**
- Create: `src/main/agent/tools/ReadFileTool.ts`
- Create: `src/main/agent/tools/WriteFileTool.ts`
- Create: `src/main/agent/tools/EditFileTool.ts`
- Create: `src/main/agent/tools/ListDirTool.ts`
- Create: `src/main/agent/tools/FindFilesTool.ts`
- Create: `src/main/agent/tools/GrepFilesTool.ts`
- Create: `src/main/agent/tools/DeleteFileTool.ts`
- Create: `src/main/agent/tools/MoveFileTool.ts`
- Modify: `src/main/agent/agents/ZipplyAgent.ts`
- Modify: `src/main/agent/core/PromptProviders.ts`
- Test: `tests/fs-tools.test.cjs`

- [ ] Step 1: Написать тесты `tests/fs-tools.test.cjs` для всех 8 тулов и их интеграции с `ToolExecutor` и `ZipplyAgent`.
- [ ] Step 2: Запустить `node --test tests/fs-tools.test.cjs` и убедиться в ожидаемом падении.
- [ ] Step 3: Реализовать все 8 инструментов, подключить их в `ZipplyAgent.ts` и обновить `PromptProviders.ts`.
- [ ] Step 4: Запустить `node --test tests/fs-tools.test.cjs` и `npm run typecheck:node`.

---

### Task 4: Интеграция в интерфейс (строки действий с `+N/-M` и inline-diff, карточка `approval_request`, persistence)

**Files:**
- Modify: `src/renderer/src/chat-timeline.ts`
- Modify: `src/renderer/src/chat-live.ts`
- Modify: `src/renderer/src/services/chatPersistence.ts`
- Modify: `src/renderer/src/assets/chat.css`
- Test: `tests/e2e/demo-renderer.test.cjs`

- [ ] Step 1: Обновить `chat-timeline.ts` (`TimelineActionRow` с поддержкой `+N/-M`, отметки диагностики и раскрывающегося `.activity-action-diff`; компонент `createApprovalCard`).
- [ ] Step 2: Обновить `chat-live.ts` (`resolveToolIcon`, обработка `tool_result` с `diff`/`diagnosticsCount`, обработка `approval_request`, автозакрытие карточек при `cancel`/`steer`/`error`/`done`).
- [ ] Step 3: Обновить `chatPersistence.ts` (сохранение `diff.added`/`diff.removed` в `PersistedToolBlock`) и добавить стили в `chat.css`.
- [ ] Step 4: Добавить E2E-тесты в `tests/e2e/demo-renderer.test.cjs` для file-tools timeline (`+N/-M`, inline-diff) и `approval_request`.

---

### Task 5: Полная верификация

- [ ] Step 1: Запустить `npm test` (все unit/integration тесты).
- [ ] Step 2: Запустить `npm run typecheck` (`typecheck:node` и `typecheck:web`).
- [ ] Step 3: Запустить `npm run test:e2e` (сборка + Playwright Chromium e2e).
