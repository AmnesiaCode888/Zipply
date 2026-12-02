# Zipply V2: Подсистема инструментов файловой системы и интеграция в интерфейс чата

**Дата:** 2026-11-30  
**Статус:** Утверждено пользователем

---

## 1. Цель и границы задачи

Спроектировать и реализовать полноценный, отказоустойчивый набор инструментов файловой системы для нового `ZipplyAgent`, объединяющий лучшие практики **Pi / Oh-My-Pi** (`hashline`-якоря), **Hermes Agent** (нечёткий каскад поиска, пагинация с `next_offset`, подсказки похожих имён, чтение офисных документов и пост-диагностика), **Claude Code** (строгий stale-read guard, `replace_all`, пакетные правки, `Glob`/`Grep` с контекстом и сортировкой по `mtime`) и **Codex CLI** (безопасная работа в песочнице, структурированный unified diff), а также качественно встроить их работу и подтверждения (`approval_request`) в ленту чата Zipply.

### Границы (Scope)
- **Входит в задачу:**
  - Общие модули файловой подсистемы в `src/main/agent/tools/fs/` (`fsShared.ts`, `hashline.ts`, `fuzzyEdit.ts`, `diffBuilder.ts`, `searchEngine.ts`).
  - 8 инструментов в `src/main/agent/tools/`: `ReadFileTool` (`read_file`), `WriteFileTool` (`write_file`), `EditFileTool` (`edit_file`), `ListDirTool` (`list_dir`), `FindFilesTool` (`find_files`), `GrepFilesTool` (`grep_files`), `DeleteFileTool` (`delete_file`), `MoveFileTool` (`move_file`).
  - Регистрация всех 8 инструментов в `ZipplyAgent` и обновление инструкций в `PromptProviders.ts`.
  - Поддержка чтения `.pdf`, `.docx`, `.xlsx`, `.ipynb` и изображений (через `ToolResult.images` и `AttachmentResolver`).
  - Быстрая пост-диагностика синтаксиса/типов (`diagnoseWorkspaceFile(..., runServer = false)`) после правок.
  - Интеграция в UI ленты чата (`chat-live.ts`, `chat-timeline.ts`, `chat.css`, `chatPersistence.ts`, `chatValidation.ts`):
    - иконки и русские подписи действий;
    - бейджи `+N` / `-M` и отметка ошибок диагностики;
    - раскрывающийся по клику компактный inline-diff прямо в строке действия;
    - интерактивная карточка подтверждения `approval_request` с кнопками «Разрешить» / «Отклонить» и корректной обработкой отмены / `steer`.
- **Не входит в задачу:**
  - Заполнение вкладок правой рабочей панели («Файлы», «Изменения») — в фокусе лента чата и безопасность.

---

## 2. Архитектура бэкенда (`src/main/agent/tools/fs/` и `src/main/agent/tools/`)

### 2.1. Общие модули `src/main/agent/tools/fs/`

1. **`hashline.ts`** — компактные контентные якоря строк (вдохновлено Oh-My-Pi):
   - Для каждой строки файла (без финального `\r`/`\n`) вычисляется 2-символьный base32/hex тег хеша (из детерминированного 32-битного FNV-1a хеша содержимого строки, алфавит `0-9A-V` или `0-9a-f` без похожих символов, 2 символа = 256–1024 вариантов на строку).
   - Формат вывода строки в `read_file`: `${lineNumber}#${tag}|${text}` (например `42#k9|  return ok`).
   - Парсер якоря `parseAnchor(anchor: string)`: принимает строго `LINE#TAG` (1-based номер строки + 2 символа тега), валидирует соответствие текущему содержимому файла. При несовпадении возвращает понятную ошибку с актуальным фрагментом вокруг указанной строки (оптимистичный лок).

2. **`fuzzyEdit.ts`** — каскадное сопоставление и применение правок:
   - Для `old_string` / `new_string` применяется поэтапный поиск совпадений (от самого строгого к мягкому):
     1. **Exact match**: побайтовое совпадение (в нормализованном `LF` представлении файла).
     2. **Line-trimmed trailing spaces**: совпадение при обрезке хвостовых пробелов у каждой строки.
     3. **Indentation-flexible (dedent/reindent)**: совпадение с сохранением относительных отступов внутри блока, если базовый отступ блока отличается; при замене `new_string` автоматически сдвигается на найденный отступ.
     4. **Trimmed + typographic whitespace/quote normalization**: сравнение trimmed-строк с нормализацией типографских кавычек/неразрывных пробелов (только если найдено ровно одно однозначное совпадение).
   - Если найдено `> 1` совпадения и `replace_all !== true`: возвращается ошибка с перечислением номеров строк всех кандидатов (до 10), чтобы модель уточнила контекст или включила `replace_all`.
   - Поддержка **пакетных правок** (`edits`) и **hashline-правок** (`anchor_edits` с `mode: 'replace' | 'insert_before' | 'insert_after' | 'delete'`). Все правки внутри одного вызова `edit_file` применяются в памяти последовательно, с проверкой пересечений диапазонов для `anchor_edits`; при ошибке любого шага файл на диске остаётся нетронутым.

3. **`diffBuilder.ts`** — структурированный и текстовый diff:
   - Использует уже установленный пакет `diff` (`structuredPatch`) для генерации:
     - компактного unified diff для ответа модели (с ограничением по числу строк/символов);
     - структурированных данных для UI: `additions`, `deletions`, `hunks` (ограниченный набор строк до ~160 строк на файл для плавного рендера в карточке действия).

4. **`fsShared.ts`** — единый слой путей, кодировок, документов, stale-check и пост-диагностики:
   - `parseToolArgs(raw)`: безопасный парсинг JSON-объекта аргументов.
   - `resolveAndInspectPath(blackboard, rawPath)`: единая обёртка над `resolveWorkspacePath` и `inspectWorkspacePath` (включая корректное извлечение `relPath` относительно `workspaceRoot`).
   - **Детект CRLF / LF и UTF-8 BOM** при чтении и сохранение исходного формата переводов строк и BOM при записи в `edit_file` / `write_file`.
   - **Проверка свежести (Stale-read guard)**:
     - `read_file` записывает SHA-256 через `recordReadFileState(blackboard, absPath, sha256)` и отмечает путь в множестве прочитанных файлов сессии `blackboard` (`readFilePaths`).
     - `edit_file`, `write_file` (для существующего непустого файла), `delete_file` проверяют `assertFileNotStale(blackboard, absPath, displayPath)`.
     - Если существующий непустой файл ни разу не читался в текущей сессии (`readFileHashes` не содержит его), `edit_file` и `write_file` требуют сначала прочитать файл через `read_file` (исключение: создание нового файла или перезапись пустого файла).
   - **Умная подсказка при `ENOENT`**: поиск до 5 похожих файлов в той же директории / корне проекта по подстроке и расстоянию Левенштейна.
   - **Извлечение документов (`.pdf`, `.docx`, `.xlsx`, `.ipynb`)**: общий декодер (с переиспользованием логики `DocumentUploads.ts` — выделяем из него `extractDocumentByExt(ext, bytes)` без привязки к `.zipply/uploads/`, не ломая существующий API `DocumentUploads.ts`), плюс аккуратный рендер ячеек `.ipynb` (`markdown` / `code` / `outputs`).
   - **Пост-диагностика**: `collectPostEditDiagnostics(workspaceRoot, absPath, relPath)` — для файлов внутри workspace с расширениями `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`, `.json`, `.jsonc`, `.css` вызывает `diagnoseWorkspaceFile(workspaceRoot, relPath, signal, false)` (без запуска внешних LSP) и возвращает до 10 диагностик и счётчик `diagnosticsCount`.

5. **`searchEngine.ts`** — быстрый обход, поиск файлов и поиск по содержимому:
   - Использует `walkProject` (`ignore` + `picomatch`, учёт вложенных `.gitignore`, запрет следования по симлинкам, лимит `MAX_WALK_VISITED`) и доп. фильтрацию (пропуск бинарных файлов, ограничение размера одного файла для `grep_files` до 2 МБ).
   - `listDirectoryTree`: обход дерева с ограничением глубины (`1..4`), сортировкой директорий перед файлами, опциональным показом скрытых файлов и пометкой симлинков.
   - `findWorkspaceFiles`: glob-поиск через `picomatch` с сортировкой по `mtime` (новейшие первые) или по имени.
   - `grepWorkspaceFiles`: поиск по RegExp или литералу с учётом регистра, фильтром `glob`, контекстными строками (`before`/`after` до 5), режимами `content | files | count` и безопасным усечением длинных строк (> 300 символов).

---

### 2.2. Контракты 8 инструментов (`src/main/agent/tools/`)

| Инструмент | Domain & Policy | Параметры | Ключевые особенности |
| --- | --- | --- | --- |
| `read_file` | `read`, `parallelSafe: true`, `cacheable: true` | `path` (req), `offset?` (1-based), `limit?` (default 250, max 1000) | Hashline `LINE#TAG\|text`, пагинация с `next_offset`, усечение сверхдлинных строк, изображения (`ToolResult.images`), `.pdf`/`.docx`/`.xlsx`/`.ipynb`, подсказки при `ENOENT`, запись `readFileHashes`. |
| `write_file` | `edit`, `mutates: true`, `parallelSafe: false` | `path` (req), `content` (req) | Атомарная запись `writeFileAtomic`, создание папок, требование чтения для существующего непустого файла + stale-check, возврат diff `+N/-M` и диагностики. |
| `edit_file` | `edit`, `mutates: true`, `parallelSafe: false` | `path` (req), `old_string?`, `new_string?`, `replace_all?`, `edits?`, `anchor_edits?` | 3 режима (одиночная замена, multi-edit, hashline-якоря), 4-уровневый fuzzy cascade, сохранение CRLF/LF и BOM, stale-check, unified diff `+N/-M` и диагностика. |
| `list_dir` | `read`, `parallelSafe: true`, `cacheable: true` | `path?` (default `.`), `depth?` (1..4, default 2), `include_hidden?` | Дерево каталогов с уважением `.gitignore`, сортировкой и лимитом записей. |
| `find_files` | `read`, `parallelSafe: true`, `cacheable: true` | `pattern` (req), `path?`, `limit?` (1..500, default 100), `sort_by?` (`mtime` \| `name`) | Glob-поиск с сортировкой по свежести или имени. |
| `grep_files` | `read`, `parallelSafe: true`, `cacheable: true` | `pattern` (req), `path?`, `glob?`, `case_sensitive?`, `literal?`, `context_lines?` (0..5), `output_mode?` (`content`\|`files`\|`count`), `max_results?` (1..200, default 80) | Regex/literal поиск по проекту или файлу, пропуск бинарных и `.gitignore`, контекст и группировка по файлам. |
| `delete_file` | `edit`, `mutates: true`, `parallelSafe: false` | `path` (req) | Удаляет только файл (директории отклоняются с подсказкой), проверка stale-check, `getApprovalRequest` с `approvalPolicy: 'respect_access_mode'` (подтверждение в `confirm` и `automatic`), возврат diff удаления. |
| `move_file` | `edit`, `mutates: true`, `parallelSafe: false` | `source` (req), `destination` (req), `overwrite?` | `getTargetPaths` на оба пути (`source` и `destination`), проверка существования `source`, защита от перезаписи без `overwrite: true`, поддержка переноса между дисками (`copy` + `unlink` fallback при `EXDEV`), обновление `readFileHashes`. |

### 2.3. Стыковка с `ToolExecutor`, `AttachmentResolver` и `PromptProviders`

- **Изображения вне workspace в `read_file`:** если изображение находится внутри `workspacePath`, возвращаем `images: [relPath]` (через существующий механизм `zipply-workspace:`). Если изображение одобрено пользователем и находится вне `workspacePath`, регистрируем его в `blackboard.getArtifact('attachmentMeta')` через расширенный метод `AttachmentResolver.registerGeneratedImage(map, buffer, mime)` (сохраняя защиту `withoutGeneratedImages`, чтобы base64 не попадал в `sessions.json`).
- **Порядок `getTargetPaths`:**
  - Single-path тулы (`read_file`, `write_file`, `edit_file`, `delete_file`) принимают параметр `path` и возвращают `[{ path, isFile: true, isMutation }]`.
  - Каталоговые тулы (`list_dir`, `find_files`, `grep_files`) принимают `path` и возвращают `[{ path: path || '.', isFile: false, isMutation: false }]`.
  - `move_file` возвращает `[{ path: source, isFile: true, isMutation: true }, { path: destination, isFile: true, isMutation: true }]`.
- **`PromptProviders.ts`:** кратко обновляем `<tool_discipline>` и `<code_and_editing_rules>` описанием новых тулов (`find_files` / `grep_files` -> `read_file` -> `edit_file` с поддержкой `hashline`-якорей и `old_string`).

---

## 3. Архитектура интеграции в интерфейс (`src/renderer/src/`)

### 3.1. Расширение `TimelineActionRow` и `chat-live.ts`

1. **Иконки и подписи (`resolveToolIcon` + `getDisplayInfo`):**
   - `read_file` -> `icon-document` (для изображений — `icon-image`), `Читаю` / `Читаю изображение`
   - `list_dir` -> `icon-folder`, `Просматриваю папку`
   - `find_files` -> `icon-search`, `Ищу файлы`
   - `grep_files` -> `icon-search`, `Ищу по коду`
   - `write_file` -> `icon-edit`, `Записываю файл`
   - `edit_file` -> `icon-patch`, `Редактирую`
   - `move_file` -> `icon-folder`, `Переношу`
   - `delete_file` -> `icon-close`, `Удаляю`

2. **Бейджи `+N / -M`, отметка диагностики и раскрывающийся inline-diff:**
   - В `tool_result.data` мутирующие инструменты передают:
     ```ts
     {
       toolIcon: 'patch' | 'edit' | ...,
       filePath: string,
       diff?: {
         additions: number
         deletions: number
         hunks: Array<{ header: string; lines: Array<{ type: 'ctx' | 'add' | 'del'; oldLine?: number; newLine?: number; text: string }> }>
         truncated?: boolean
       },
       diagnosticsCount?: number
     }
     ```
   - `TimelineActionRow` получает метод `setDetails(details)` (или обновление через `rewrite`):
     - Рядом с текстом действия появляются аккуратные счётчики `+N` / `-M` и (если `diagnosticsCount > 0`) тихий индикатор ошибок.
     - Если есть `diff.hunks` и в них есть строки, строка действия становится раскрывающейся кнопкой (`.activity-action-toggle` с `aria-expanded`), а под ней плавно раскрывается компактный блок `.activity-action-diff` на поверхности `#171717` с тонкой рамкой `#303030`, номерами строк и мягкой подсветкой добавленных/удалённых строк (без неонового свечения и лишней пестроты, строго по `DESIGN.md`).
   - В `PersistedToolBlock` (`chatPersistence.ts`) и `chatValidation.ts` сохраняем `diff: { added, removed }` (схема в `chatValidation.ts` уже поддерживает `value.diff.added` / `value.diff.removed`!).

### 3.2. Карточка подтверждения `approval_request`

- В `src/renderer/src/chat-live.ts`:
  - Обрабатываем событие `approval_request` (`approvalId`, `command`, `kind`, `target`, `cwd`, `details`, `requestId`).
  - Создаём в текущем `turn` интерактивную карточку `.approval-card` (через компонент в `chat-timeline.ts` или отдельный `approval-card.ts`), оформленную в стиле карточек Zipply (`#202020` / `#171717`, тонкая обводка `#303030`, радиус `14px`, заголовок с иконкой по `kind`, путь/команда моноширинным или инлайн-кодом, детали и две кнопки без обводок: «Отклонить» в `#2a2a2a` и «Разрешить» цвета акцента `--accent`).
  - Нажатие вызывает `window.api.agent.approve(requestId, approvalId, approved)` и переводит карточку в спокойное итоговое состояние («Разрешено» / «Отклонено»).
  - При `cancel()`, `steer` (`steer_applied` / `addToWork`), `error` или `done` все незакрытые карточки подтверждения автоматически закрываются со статусом «Отменено» (синхронно с поведением `AgentInteractionBroker.rejectApprovalsForRequest`).

---

## 4. План верификации

1. **Модульные тесты бэкенда (`node --test`):**
   - `tests/fs-tools-core.test.cjs`: тесты `hashline`, `fuzzyEdit` (все 4 уровня каскада, неоднозначность, `replace_all`, `edits[]`, `anchor_edits[]`, откат при ошибке, сохранение CRLF/BOM), `diffBuilder`.
   - `tests/fs-tools.test.cjs`: полная матрица 8 тулов (`read_file` — текст/пагинация/hashline/изображения/офисные файлы/PDF/ipynb/`ENOENT`-подсказки; `write_file` — создание/перезапись/stale guard; `edit_file` — fuzzy/anchors/batch/диагностика; `list_dir`, `find_files`, `grep_files`; `delete_file` и `move_file` включая `getTargetPaths` и approval-политику), плюс интеграция с `ToolExecutor` (`read-only`, `confirm`, `automatic`, external paths, cache invalidation) и `ZipplyAgent`.
2. **E2E-тесты интерфейса (`tests/e2e/demo-renderer.test.cjs`):**
   - Сценарий живого запуска с моком `window.api.agent`: вызов `read_file` -> `edit_file` с `diff` -> проверка бейджей `+N/-M`, раскрытие/скрытие inline-diff, отправка `approval_request` и подтверждение/отклонение через кнопки карточки.
   - Полный прогон `npm test`, `npm run typecheck` и `npm run test:e2e`.
