# In-App Document, Spreadsheet, PDF & Rich Media Viewers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable opening and interactively viewing PDF, CSV/TSV, XLSX/XLSM/ODS, Word documents (DOCX/ODT/RTF/DOC), PowerPoint presentations (PPTX), Jupyter Notebooks (IPYNB), ZIP archives (with in-place entry preview), audio files (MP3/WAV/OGG/FLAC/M4A/AAC/OPUS), and SVG graphics directly inside Zipply — from the «Файлы» workspace panel, from anywhere on disk via a secure file picker («Открыть файл…»), from chat attachment cards/inline chips, and from composer attachments prior to sending.

**Architecture:** `src/shared/workspaceFiles.ts` and `src/shared/attachments.ts` extend `WorkspaceFilePreview` and `AttachmentKind` (`'audio'`) with strongly typed preview contracts. In Electron main, dedicated read-only inspectors (`SpreadsheetInspector.ts` using installed `exceljs` + `fflate`, `OfficeDocumentInspector.ts` using installed `mammoth` + `fflate` + safe HTML sanitization, `ArchiveInspector.ts` using `fflate`, and `ExternalFileRegistry.ts` for dialog-picked files via opaque tokens) plug into a shared `readFilePreviewFromPath` pipeline in `WorkspaceFiles.ts` and IPC endpoints in `WorkspaceIpcHandler.ts`. In the renderer, modular viewers (`csv-parser.ts`, `csv-viewer.ts`, `spreadsheet-viewer.ts`, `pdf-viewer.ts` powered by `pdfjs-dist@4.10.38`, `document-viewer.ts`, `notebook-viewer.ts`, `archive-viewer.ts`, `audio-player.ts`, `svg-viewer.ts`, and a shared `data-table-widget.ts` also reused by `workspace-sqlite-view.ts`) mount both inside `workspace-diff-view.ts` and inside a fullscreen/composer `universal-preview-modal.ts` (matching `.media-lightbox`). `chat-timeline.ts` and `composer-editor.ts` route previewable attachments (including `.zipply/uploads/...`) to the in-app viewer by default while preserving OS open/reveal actions in the context menu and viewer header.

**Tech Stack:** TypeScript, Electron 33 (`dialog`, `ipcMain`, `shell`), Vite (`electron-vite`), `pdfjs-dist@4.10.38`, `pdf-parse` (fallback text), `exceljs`, `mammoth`, `fflate`, `sql.js`, `markdown-it` + `katex`, `highlight.js`, Node `node:test`, `esbuild`, Playwright (`playwright-core`).

**Spec:** Inline architectural plan (user requested immediate plan generation: «сделай сразу план щас»).

## Global Constraints
- Follow `DESIGN.md`: `#101010` window background, `#141414` viewer body, `#171717` / `#202020` / `#1c1c1c` panels and sticky headers, `#242424` (`--control-surface`) inputs, `#303030` (`--outline`) borders, `0.4px` micro-outlines, dynamic `--accent` (`#0088ff` default), and `prefers-reduced-motion: reduce` support.
- Preserve strict CSP in `src/renderer/index.html`: allow `worker-src 'self' blob:` for the PDF.js worker, keep `img-src 'self' https: blob:` and `media-src 'self' blob:` (NEVER inject `data:` URLs into `<img>` or `<audio>` — convert embedded `.docx`/`.pptx`/`.ipynb`/`.svg` binary payloads to `blob:` URLs and revoke them on `destroy()`).
- Sanitize all HTML emitted by `mammoth` or `.odt`/`.ipynb` parsers through a strict allowlist sanitizer (no `<script>`, `<iframe>`, `<object>`, `<style>`, `on*`, or `javascript:` URLs).
- Enforce ZIP-bomb & file-size limits before parsing: PDF `<= 50 МБ`, Audio `<= 50 МБ`, ZIP `<= 50 МБ` (`<= 10 000` entries, `<= 512 МБ` uncompressed), Office (`xlsx`/`xlsm`/`ods`/`docx`/`odt`/`rtf`/`doc`/`pptx`) `<= 30 МБ` (`<= 5 000` entries, `<= 100 МБ` uncompressed), editable text/CSV/IPYNB/SVG `<= 2 МБ` (and read-only large CSV `2..20 МБ`).
- Never let the renderer pass arbitrary OS paths to preview external files: `workspace:pickAndOpenExternalFile` must use `dialog.showOpenDialog` in main and return an opaque session-scoped token mapped in `ExternalFileRegistry`.
- Keep all existing tests and DOM contracts working (`tests/workspace-files-preview.test.cjs`, `tests/e2e/demo-renderer.test.cjs` SQLite/image/video/composer flows).
- Note on Windows shell in this environment: if `node` / `npm` is not on default PATH, run via `"C:\Program Files\nodejs\node.exe"` and `"C:\Program Files\nodejs\npm.cmd"`.
- Verification commands after completion: `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e`.

---

## File Map

### Created Files
- `src/main/services/SpreadsheetInspector.ts` — `.xlsx`/`.xlsm` (`exceljs`) + `.ods` (`fflate` XML) parser, sheet/row/merge/formula extraction, search & pagination.
- `src/main/services/OfficeDocumentInspector.ts` — `.docx` (`mammoth` + embedded images + HTML sanitizer), `.odt` (`fflate`), `.rtf`, `.doc` text probe, `.pptx` slides/notes/media inspector.
- `src/main/services/ArchiveInspector.ts` — `.zip` directory/entry listing (`fflate`) + single-entry bounded preview extraction.
- `src/main/services/ExternalFileRegistry.ts` — per-WebContents opaque token store for dialog-picked external files.
- `src/renderer/src/viewers/csv-parser.ts` — RFC-4180 CSV/TSV parser, delimiter detector, numeric-aware sorter.
- `src/renderer/src/viewers/data-table-widget.ts` — shared virtualized/paginated dark table component used by SQLite, CSV, and XLSX/ODS viewers.
- `src/renderer/src/viewers/csv-viewer.ts` — interactive CSV/TSV table viewer (`Таблица / Raw`, delimiter selector, header toggle, search, sort).
- `src/renderer/src/viewers/spreadsheet-viewer.ts` — multi-sheet XLSX/XLSM/ODS viewer with sheet chips, formula tooltips, merged cells, search, pagination.
- `src/renderer/src/viewers/pdf-viewer.ts` — `pdfjs-dist@4.10.38` canvas + selectable `TextLayer` viewer with lazy scroll rendering, zoom, page jump, search, text fallback.
- `src/renderer/src/viewers/document-viewer.ts` — DOCX/ODT/RTF/DOC document viewer (`Документ / Текст`, outline TOC, stats, copy) and PPTX slide viewer.
- `src/renderer/src/viewers/notebook-viewer.ts` — Jupyter `.ipynb` Markdown (KaTeX) + highlighted code + cell outputs & embedded images (`Блокнот / Raw`).
- `src/renderer/src/viewers/archive-viewer.ts` — ZIP explorer with search and click-to-preview nested files without disk extraction.
- `src/renderer/src/viewers/audio-player.ts` — custom Zipply audio player (Play/Pause, seek bar, time, volume, `1×..2×` speed, optional waveform).
- `src/renderer/src/viewers/svg-viewer.ts` — safe `blob:` SVG preview (`Превью / Код`, backdrop toggle, zoom).
- `src/renderer/src/viewers/universal-preview-modal.ts` — `<dialog class="doc-lightbox">` fullscreen / composer / demo-mode preview shell.
- `src/renderer/src/viewers/browser-preview-decoder.ts` — pure browser/demo preview decoder from `File` / `Uint8Array` (CSV, PDF, audio, SVG, IPYNB, ZIP, text/image/video).
- `src/renderer/src/assets/file-type-icons/{csv,xlsx,docx,pptx,zip,audio,ipynb}.svg` — crisp colored type badges matching `pdf.svg` / `sqlite.svg`.
- Tests: `tests/csv-parser.test.cjs`, `tests/spreadsheet-inspector.test.cjs`, `tests/office-document-inspector.test.cjs`, `tests/archive-inspector.test.cjs`.

### Modified Files
- `package.json` / `package-lock.json` — add `pdfjs-dist@4.10.38`.
- `src/renderer/index.html` — update CSP with `worker-src 'self' blob:`.
- `src/shared/attachments.ts`, `src/shared/workspaceFiles.ts` — `'audio'` kind + new `WorkspaceFilePreview` union members & query/archive/external DTOs.
- `src/main/services/DocumentUploads.ts` — audio detection + `.pptx`/`.odt`/`.rtf` text extraction for AI context.
- `src/main/services/WorkspaceFiles.ts` — shared `inspectWorkspaceFilePath`, new format routing, `queryWorkspaceSpreadsheet`, `readWorkspaceArchiveEntry`.
- `src/main/ipc/WorkspaceIpcHandler.ts`, `src/preload/index.ts`, `src/preload/index.d.ts` — new IPC channels & preload APIs.
- `src/renderer/src/services/workspaceContext.ts` — `OpenWorkspaceFileRequest` supporting `{ filePath, displayName?, externalToken? }`.
- `src/renderer/src/file-icons.ts` — resolve new file-type SVG icons.
- `src/renderer/src/workspace-sqlite-view.ts` — reuse shared `data-table-widget.ts` table renderer.
- `src/renderer/src/workspace-diff-view.ts` — mount new viewers, `displayName` & `externalToken`, `"На весь экран"` & `"Открыть в программе ОС"` actions.
- `src/renderer/src/workspace-files-view.ts` — `"Открыть файл…"` toolbar button + external token tab opening.
- `src/renderer/src/chat-timeline.ts` — click-to-open in-app for uploaded/workspace/demo files (`.zipply/uploads/...` included), audio handling, context menu options.
- `src/renderer/src/composer-segments.ts`, `src/renderer/src/composer-editor.ts`, `src/renderer/src/composer.ts` — `'audio'` kind detection + double-click/preview button for document/table/archive/audio attachments in composer tray.
- `src/renderer/src/assets/workspace-panel.css`, `src/renderer/src/assets/chat.css` — viewer styles following `DESIGN.md`.
- `tests/workspace-files-preview.test.cjs`, `tests/e2e/demo-renderer.test.cjs` — unit & E2E coverage.

---

### Task 1: Dependencies, CSP & Shared Preview/Attachment Contracts

**Files:**
- Modify: `package.json`
- Modify: `src/renderer/index.html:7`
- Modify: `src/shared/attachments.ts:1-12,88-96`
- Modify: `src/shared/workspaceFiles.ts:1-17`
- Test: `tests/workspace-files-preview.test.cjs`

**Interfaces:**
- Produces in `src/shared/attachments.ts`:
  - `AttachmentKind = 'image' | 'video' | 'audio' | 'document' | 'text' | 'sqlite' | 'archive' | 'binary'`
- Produces in `src/shared/workspaceFiles.ts`:
  - `EmbeddedMediaAsset`: `{ id: string; mime: string; bytes: Uint8Array }`
  - `SpreadsheetMergeRange`: `{ row: number; col: number; rowSpan: number; colSpan: number }`
  - `SpreadsheetCellValue`: `{ text: string; formula?: string; kind: 'empty' | 'string' | 'number' | 'boolean' | 'date' | 'error' }`
  - `SpreadsheetSheetMeta`: `{ name: string; rowCount: number; colCount: number }`
  - `SpreadsheetPageData`: `{ sheet: string; columns: string[]; rows: SpreadsheetCellValue[][]; merges: SpreadsheetMergeRange[]; totalRows: number; totalCols: number; offset: number; limit: number; truncated: boolean; elapsedMs: number }`
  - `SpreadsheetQueryRequest`: `{ sheet?: string; offset?: number; limit?: number; search?: string }`
  - `DocumentHeading`: `{ level: number; text: string; id: string }`
  - `DocumentStats`: `{ words: number; chars: number; paragraphs: number }`
  - `PptxSlideData`: `{ index: number; title: string; texts: string[]; tables: string[][][]; notes: string; imageIds: string[] }`
  - `ArchiveEntryInfo`: `{ path: string; name: string; dir: boolean; size: number; compressedSize: number; ext: string }`
  - `ExternalFileTarget`: `{ token: string; name: string; size: number }`
  - `WorkspaceFilePreview` union adding `pdf`, `csv`, `spreadsheet`, `docx`, `pptx`, `archive`, `audio` and expanding `too-large.mediaType` to `'image' | 'video' | 'audio' | 'pdf' | 'spreadsheet' | 'document' | 'archive' | 'text' | 'sqlite'`.

- [ ] **Step 1: Install `pdfjs-dist@4.10.38` (Node >= 20 / Electron 33 Chromium 130 compatible)**

Run:
```bash
npm install pdfjs-dist@4.10.38 --save
```
(Or on Windows if `npm` isn't on PATH: `& "C:\Program Files\nodejs\npm.cmd" install pdfjs-dist@4.10.38 --save`)
Verify `package.json` includes `"pdfjs-dist": "^4.10.38"` and `node_modules/pdfjs-dist/build/pdf.worker.min.mjs` exists.

- [ ] **Step 2: Write failing contract test in `tests/workspace-files-preview.test.cjs`**

Append to `tests/workspace-files-preview.test.cjs`:
```js
test('shared attachment contracts accept audio kind and summarize it clearly', () => {
  const { isChatAttachment, summarizeAttachmentsForTitle, ATTACHMENT_KINDS } = load('src/shared/attachments.ts')
  assert.ok(ATTACHMENT_KINDS.includes('audio'))
  assert.equal(isChatAttachment({
    id: 'att-audio',
    name: 'voice-note.mp3',
    path: '.zipply/uploads/12345678-1234-1234-1234-123456789012.mp3',
    kind: 'audio',
    mime: 'audio/mpeg',
    size: 1024
  }), true)
  assert.match(summarizeAttachmentsForTitle([{ name: 'voice-note.mp3', kind: 'audio' }]), /Аудио: voice-note\.mp3/)
})
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test tests/workspace-files-preview.test.cjs`
Expected: FAIL (`ATTACHMENT_KINDS.includes('audio')` is false).

- [ ] **Step 4: Update `src/shared/attachments.ts`, `src/shared/workspaceFiles.ts`, and `src/renderer/index.html`**

In `src/shared/attachments.ts`:
```ts
export type AttachmentKind = 'image' | 'video' | 'audio' | 'document' | 'text' | 'sqlite' | 'archive' | 'binary'

export const ATTACHMENT_KINDS: readonly AttachmentKind[] = [
  'image',
  'video',
  'audio',
  'document',
  'text',
  'sqlite',
  'archive',
  'binary'
]
```
And in `summarizeAttachmentsForTitle`:
```ts
    .map(att => {
      const label = att.kind === 'image'
        ? 'Фото'
        : att.kind === 'video'
          ? 'Видео'
          : att.kind === 'audio'
            ? 'Аудио'
            : 'Файл'
      return `[${label}: ${att.name}]`
    })
```

In `src/shared/workspaceFiles.ts`:
```ts
export interface WorkspaceFileEntry { name: string; path: string; kind: 'file' | 'directory' }
export type WorkspaceFilesResult<T> = { data: T; error?: never } | { data?: never; error: string }
export interface WorkspaceDiagnostic { line: number; column: number; endLine?: number; endColumn?: number; message: string; category: string; code?: string | number }
export interface WorkspaceDiagnostics { supported: boolean; items: WorkspaceDiagnostic[]; truncated?: boolean; reason?: string; needsServer?: boolean; scope?: 'syntax' | 'semantic' }
export type SqliteCellValue = string | number | boolean | null
export interface SqliteColumnInfo { name: string; type: string; pk: boolean; notnull: boolean }
export interface SqliteTableInfo { name: string; type: 'table' | 'view'; rowCount: number; columns: SqliteColumnInfo[] }
export interface SqliteQueryResult { columns: string[]; rows: SqliteCellValue[][]; totalRows?: number; truncated?: boolean; elapsedMs: number }
export interface SqliteQueryRequest { table?: string; sql?: string; limit?: number; offset?: number }

export interface EmbeddedMediaAsset {
  id: string
  mime: string
  bytes: Uint8Array
}

export interface SpreadsheetMergeRange {
  row: number
  col: number
  rowSpan: number
  colSpan: number
}

export interface SpreadsheetCellValue {
  text: string
  formula?: string
  kind: 'empty' | 'string' | 'number' | 'boolean' | 'date' | 'error'
}

export interface SpreadsheetSheetMeta {
  name: string
  rowCount: number
  colCount: number
}

export interface SpreadsheetPageData {
  sheet: string
  columns: string[]
  rows: SpreadsheetCellValue[][]
  merges: SpreadsheetMergeRange[]
  totalRows: number
  totalCols: number
  offset: number
  limit: number
  truncated: boolean
  elapsedMs: number
}

export interface SpreadsheetQueryRequest {
  sheet?: string
  offset?: number
  limit?: number
  search?: string
}

export interface DocumentHeading {
  level: number
  text: string
  id: string
}

export interface DocumentStats {
  words: number
  chars: number
  paragraphs: number
}

export interface PptxSlideData {
  index: number
  title: string
  texts: string[]
  tables: string[][][]
  notes: string
  imageIds: string[]
}

export interface ArchiveEntryInfo {
  path: string
  name: string
  dir: boolean
  size: number
  compressedSize: number
  ext: string
}

export interface ExternalFileTarget {
  token: string
  name: string
  size: number
}

export type PreviewMediaType =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'spreadsheet'
  | 'document'
  | 'archive'
  | 'text'
  | 'sqlite'

export type WorkspaceFilePreview =
  | { kind: 'text'; text: string; size: number }
  | { kind: 'csv'; text: string; size: number; truncated: boolean }
  | { kind: 'image'; mime: string; bytes: Uint8Array; size: number }
  | { kind: 'video'; mime: string; bytes: Uint8Array; size: number }
  | { kind: 'audio'; mime: string; bytes: Uint8Array; size: number }
  | { kind: 'pdf'; bytes: Uint8Array; size: number; fallbackText?: string }
  | { kind: 'sqlite'; size: number; tables: SqliteTableInfo[]; initialTable?: string; initialData?: SqliteQueryResult }
  | { kind: 'spreadsheet'; format: 'xlsx' | 'xlsm' | 'ods'; size: number; sheets: SpreadsheetSheetMeta[]; activeSheet: string; data: SpreadsheetPageData }
  | { kind: 'docx'; format: 'docx' | 'odt' | 'rtf' | 'doc'; size: number; html: string; plainText: string; images: EmbeddedMediaAsset[]; headings: DocumentHeading[]; stats: DocumentStats; warning?: string }
  | { kind: 'pptx'; size: number; slides: PptxSlideData[]; images: EmbeddedMediaAsset[] }
  | { kind: 'archive'; format: 'zip'; size: number; totalEntries: number; totalUncompressed: number; truncated: boolean; entries: ArchiveEntryInfo[] }
  | { kind: 'too-large'; size: number; maxSize: number; mediaType: PreviewMediaType }
  | { kind: 'binary'; size: number }
```

In `src/renderer/index.html:7`, update CSP:
```html
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' https: blob:; media-src 'self' blob:" />
```

- [ ] **Step 5: Run test and typecheck**

Run: `node --test tests/workspace-files-preview.test.cjs && npm run typecheck`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json src/renderer/index.html src/shared/attachments.ts src/shared/workspaceFiles.ts tests/workspace-files-preview.test.cjs
git commit -m "feat: add preview contracts for pdf, spreadsheets, docs, pptx, archives, and audio"
```

---

### Task 2: Spreadsheet Inspector (`XLSX`, `XLSM`, `ODS`)

**Files:**
- Create: `src/main/services/SpreadsheetInspector.ts`
- Test: `tests/spreadsheet-inspector.test.cjs`

**Interfaces:**
- Produces in `src/main/services/SpreadsheetInspector.ts`:
  - `inspectSpreadsheetBytes(bytes: Uint8Array, format: 'xlsx' | 'xlsm' | 'ods'): Promise<{ sheets: SpreadsheetSheetMeta[]; activeSheet: string; data: SpreadsheetPageData }>`
  - `querySpreadsheetBytes(bytes: Uint8Array, format: 'xlsx' | 'xlsm' | 'ods', req: SpreadsheetQueryRequest): Promise<SpreadsheetPageData>`
- Consumes: `exceljs`, `fflate` (`unzipSync`), `../../shared/workspaceFiles`.

- [ ] **Step 1: Write failing test `tests/spreadsheet-inspector.test.cjs`**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const ExcelJS = require('exceljs')
const { zipSync, strToU8 } = require('fflate')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('SpreadsheetInspector reads multi-sheet xlsx with formulas, merges, search, and paging', async () => {
  const { inspectSpreadsheetBytes, querySpreadsheetBytes } = load('src/main/services/SpreadsheetInspector.ts')
  const wb = new ExcelJS.Workbook()
  const s1 = wb.addWorksheet('Sales')
  s1.addRow(['Item', 'Qty', 'Price', 'Total'])
  s1.addRow(['Apple', 3, 10, { formula: 'B2*C2', result: 30 }])
  s1.addRow(['Banana', 2, 15, { formula: 'B3*C3', result: 30 }])
  s1.mergeCells('A4:D4')
  s1.getCell('A4').value = 'Summary'
  const s2 = wb.addWorksheet('Meta')
  s2.addRow(['Owner', 'Zipply'])

  const buf = new Uint8Array(await wb.xlsx.writeBuffer())
  const inspected = await inspectSpreadsheetBytes(buf, 'xlsx')
  assert.deepEqual(inspected.sheets.map(s => s.name), ['Sales', 'Meta'])
  assert.equal(inspected.activeSheet, 'Sales')
  assert.equal(inspected.data.rows[1][0].text, 'Apple')
  assert.equal(inspected.data.rows[1][3].text, '30')
  assert.equal(inspected.data.rows[1][3].formula, 'B2*C2')
  assert.ok(inspected.data.merges.some(m => m.row === 3 && m.col === 0 && m.colSpan === 4))

  const secondSheet = await querySpreadsheetBytes(buf, 'xlsx', { sheet: 'Meta' })
  assert.equal(secondSheet.rows[0][1].text, 'Zipply')

  const filtered = await querySpreadsheetBytes(buf, 'xlsx', { sheet: 'Sales', search: 'banana' })
  assert.equal(filtered.rows.length, 1)
  assert.equal(filtered.rows[0][0].text, 'Banana')
})

test('SpreadsheetInspector reads .ods spreadsheets safely via fflate', async () => {
  const { inspectSpreadsheetBytes } = load('src/main/services/SpreadsheetInspector.ts')
  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
  <office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
    <office:body><office:spreadsheet>
      <table:table table:name="Budget">
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>Month</text:p></table:table-cell>
          <table:table-cell office:value-type="float" office:value="42"><text:p>42</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell table:number-columns-repeated="2" office:value-type="string"><text:p>Repeat</text:p></table:table-cell>
        </table:table-row>
      </table:table>
    </office:spreadsheet></office:body>
  </office:document-content>`
  const odsBytes = zipSync({ 'content.xml': strToU8(contentXml) })
  const res = await inspectSpreadsheetBytes(odsBytes, 'ods')
  assert.equal(res.sheets[0].name, 'Budget')
  assert.equal(res.data.rows[0][0].text, 'Month')
  assert.equal(res.data.rows[0][1].kind, 'number')
  assert.equal(res.data.rows[1][0].text, 'Repeat')
  assert.equal(res.data.rows[1][1].text, 'Repeat')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/spreadsheet-inspector.test.cjs`
Expected: FAIL with missing `src/main/services/SpreadsheetInspector.ts`.

- [ ] **Step 3: Implement `src/main/services/SpreadsheetInspector.ts`**

Include:
- `assertSafeZipArchive(bytes)` using `fflate.unzipSync` filter checking `entries <= 5000` and `totalUncompressed <= 100 * 1024 * 1024` (reusable guard helper!).
- `colIndexToLetters(index)` (`0 -> A`, `25 -> Z`, `26 -> AA`), `parseCellRef(ref)` (`A4 -> { row: 3, col: 0 }`) for `sheet.model.merges`.
- `.xlsx` / `.xlsm` extraction via `ExcelJS.Workbook().xlsx.load(Buffer.from(bytes) as any)`:
  - Extract cell display text (`cell.text` fallback to `result`), `formula` (from `cell.formula` or `cell.value?.formula`), and `kind` (`empty`, `number`, `boolean`, `date`, `error`, `string`).
  - Support `offset`, `limit` (default `200`, max `500`), `search` (case-insensitive substring across row cells; preserve row count & truncated flag).
- `.ods` extraction via `fflate.unzipSync` reading `content.xml`, parsing `<table:table>`, `<table:table-row>`, `<table:table-cell>` (handling `table:number-columns-repeated` up to `256` and `table:number-rows-repeated` up to `100` for empty trailing padding suppression, `table:number-columns-spanned` / `table:number-rows-spanned`, XML entity unescaping).

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/spreadsheet-inspector.test.cjs`
Expected: PASS (2/2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/main/services/SpreadsheetInspector.ts tests/spreadsheet-inspector.test.cjs
git commit -m "feat: add SpreadsheetInspector for xlsx, xlsm, and ods files"
```

---

### Task 3: Office Document & Presentation Inspector (`DOCX`, `ODT`, `RTF`, `DOC`, `PPTX`)

**Files:**
- Create: `src/main/services/OfficeDocumentInspector.ts`
- Test: `tests/office-document-inspector.test.cjs`

**Interfaces:**
- Produces in `src/main/services/OfficeDocumentInspector.ts`:
  - `sanitizeDocumentHtml(rawHtml: string): { html: string; headings: DocumentHeading[] }`
  - `inspectOfficeDocumentBytes(bytes: Uint8Array, format: 'docx' | 'odt' | 'rtf' | 'doc'): Promise<{ format: 'docx' | 'odt' | 'rtf' | 'doc'; html: string; plainText: string; images: EmbeddedMediaAsset[]; headings: DocumentHeading[]; stats: DocumentStats; warning?: string }>`
  - `inspectPptxBytes(bytes: Uint8Array): Promise<{ slides: PptxSlideData[]; images: EmbeddedMediaAsset[] }>`
- Consumes: `mammoth`, `fflate` (`unzipSync`), `../../shared/workspaceFiles`.

- [ ] **Step 1: Write failing test `tests/office-document-inspector.test.cjs`**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const { zipSync, strToU8 } = require('fflate')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('sanitizeDocumentHtml strips unsafe tags/attrs and extracts headings', () => {
  const { sanitizeDocumentHtml } = load('src/main/services/OfficeDocumentInspector.ts')
  const dirty = '<h1 onclick="alert(1)">Report</h1><script>evil()</script><p><a href="javascript:alert(1)">bad</a><a href="https://zipply.my">ok</a><img src="data:text/html,xss"><img src="zipply-embedded://img-1"></p>'
  const clean = sanitizeDocumentHtml(dirty)
  assert.doesNotMatch(clean.html, /<script|onclick|javascript:|data:text\/html/i)
  assert.match(clean.html, /id="doc-h-1"/)
  assert.match(clean.html, /zipply-embedded:\/\/img-1/)
  assert.match(clean.html, /rel="noopener noreferrer"/)
  assert.deepEqual(clean.headings, [{ level: 1, text: 'Report', id: 'doc-h-1' }])
})

test('inspectOfficeDocumentBytes parses docx, odt, and rtf safely', async () => {
  const { inspectOfficeDocumentBytes } = load('src/main/services/OfficeDocumentInspector.ts')
  const docxBytes = zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Heading One</w:t></w:r></w:p><w:p><w:r><w:t>Hello Zipply</w:t></w:r></w:p></w:body></w:document>')
  })
  const docxRes = await inspectOfficeDocumentBytes(docxBytes, 'docx')
  assert.equal(docxRes.format, 'docx')
  assert.match(docxRes.plainText, /Hello Zipply/)
  assert.ok(docxRes.stats.words >= 3)

  const odtBytes = zipSync({
    'content.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:h text:outline-level="1">ODT Title</text:h><text:p>ODT Body</text:p></office:text></office:body></office:document-content>')
  })
  const odtRes = await inspectOfficeDocumentBytes(odtBytes, 'odt')
  assert.equal(odtRes.headings[0].text, 'ODT Title')
  assert.match(odtRes.plainText, /ODT Body/)

  const rtfRes = await inspectOfficeDocumentBytes(Buffer.from('{\\rtf1\\ansi {\\b Bold} line\\par Second line}', 'utf8'), 'rtf')
  assert.match(rtfRes.html, /<strong>Bold<\/strong>/)
  assert.match(rtfRes.plainText, /Second line/)
})

test('inspectPptxBytes extracts ordered slides, notes, and embedded media', async () => {
  const { inspectPptxBytes } = load('src/main/services/OfficeDocumentInspector.ts')
  const pngStub = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const pptxBytes = zipSync({
    'ppt/presentation.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'),
    'ppt/_rels/presentation.xml.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'),
    'ppt/slides/slide1.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Deck Title</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>Bullet point</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'),
    'ppt/slides/_rels/slide1.xml.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>'),
    'ppt/notesSlides/notesSlide1.xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Speaker note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>'),
    'ppt/media/image1.png': pngStub
  })
  const deck = await inspectPptxBytes(pptxBytes)
  assert.equal(deck.slides.length, 1)
  assert.equal(deck.slides[0].title, 'Deck Title')
  assert.deepEqual(deck.slides[0].texts, ['Bullet point'])
  assert.equal(deck.slides[0].notes, 'Speaker note')
  assert.equal(deck.images.length, 1)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/office-document-inspector.test.cjs`
Expected: FAIL with missing `src/main/services/OfficeDocumentInspector.ts`.

- [ ] **Step 3: Implement `src/main/services/OfficeDocumentInspector.ts`**

Key implementation rules:
- **ZIP-bomb guard** before `mammoth` / `.odt` / `.pptx` extraction (`<= 5000` entries, `<= 100 MB` uncompressed).
- **Embedded `.docx` images**: pass `convertImage: mammoth.images.imgElement(async image => { ... })` that reads `await image.readAsBase64String()` -> `Buffer.from(b64, 'base64')` -> stores `{ id: imgId, mime: image.contentType, bytes }` in `images[]` (capped at e.g. 50 images / 20 МБ total) and returns `{ src: 'zipply-embedded://' + imgId }`! That way CSP-forbidden `data:` URLs are NEVER produced; the renderer replaces `zipply-embedded://<id>` with `URL.createObjectURL(blob)`!
- **`sanitizeDocumentHtml(rawHtml)`**: tag/attribute allowlist (`h1..h6`, `p`, `br`, `hr`, `strong`, `b`, `em`, `i`, `u`, `s`, `sub`, `sup`, `blockquote`, `pre`, `code`, `ul`, `ol`, `li`, `table`, `thead`, `tbody`, `tr`, `th`, `td`, `a`, `img`, `span`, `div`).
  - `a[href]`: allow only `https:`, `http:`, `mailto:`, `#`. Add `target="_blank" rel="noopener noreferrer"` for external links.
  - `img[src]`: allow only `zipply-embedded://...`.
  - `th/td`: allow numeric `colspan`/`rowspan`.
  - Strip all other tags/attrs (especially `<script>`, `<style>`, `<iframe>`, `on*`).
  - Inject deterministic `id="doc-h-N"` onto headings and populate `DocumentHeading[]`.
- **`.rtf` parser**: lightweight token state machine handling group depth `{...}`, skipping metadata destinations (`\fonttbl`, `\colortbl`, `\stylesheet`, `\info`, `\pict`), decoding `\uN?` unicode escapes and `\'hh` hex bytes (`win1251` fallback via `TextDecoder('windows-1251')` when `\ansicpg1251` present), `\par`/`\line`, `\b`, `\i`, `\bullet`, emitting clean escaped HTML + `plainText`.
- **`.doc` probe**: verify OLE2 magic `D0 CF 11 E0 A1 B1 1A E1`, extract readable UTF-16LE/ASCII text chunks if unencrypted, set `warning: 'Устаревший бинарный формат .doc поддерживается ограниченно. Для точного форматирования откройте файл в системном приложении.'`.
- **`.pptx` inspector**: read `ppt/presentation.xml` + `ppt/_rels/presentation.xml.rels` for true slide order (`p:sldIdLst` -> `r:id` -> `slides/slideN.xml`), extract `<a:t>` paragraphs (separating first title shape `<p:ph type="title|ctrTitle">` as `slide.title`), `<a:tbl>` tables, slide `.rels` images (`../media/...` -> `images[]`), and `notesSlides` text.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/office-document-inspector.test.cjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/services/OfficeDocumentInspector.ts tests/office-document-inspector.test.cjs
git commit -m "feat: add OfficeDocumentInspector for docx, odt, rtf, doc, and pptx"
```

---

### Task 4: Archive Inspector (`ZIP`) & Extended Workspace Preview + External File Picker

**Files:**
- Create: `src/main/services/ArchiveInspector.ts`
- Create: `src/main/services/ExternalFileRegistry.ts`
- Modify: `src/main/services/DocumentUploads.ts:20-55,241-263,570-635`
- Modify: `src/main/agent/tools/ReadFileTool.ts:50-55,97-100,310-355`
- Modify: `src/main/agent/core/PromptProviders.ts:56-58`
- Modify: `src/main/services/WorkspaceFiles.ts:10-40,163-236`
- Modify: `src/main/ipc/WorkspaceIpcHandler.ts:1-37,165-186,625-692`
- Modify: `src/preload/index.ts:205-266`
- Modify: `src/preload/index.d.ts:145-195`
- Test: `tests/archive-inspector.test.cjs`
- Test: `tests/workspace-files-preview.test.cjs`

**Interfaces:**
- Produces in `src/main/services/ArchiveInspector.ts`:
  - `inspectZipArchiveBytes(bytes: Uint8Array): { totalEntries: number; totalUncompressed: number; truncated: boolean; entries: ArchiveEntryInfo[] }`
  - `readZipEntryBytes(archiveBytes: Uint8Array, entryPath: string, maxBytes?: number): { bytes: Uint8Array; name: string }`
- Produces in `src/main/services/ExternalFileRegistry.ts`:
  - `ExternalFileRegistry` class with `register(senderId: number, absPath: string): ExternalFileTarget`, `resolve(senderId: number, token: string): string`, `clearSender(senderId: number): void`.
- Produces in `src/main/services/WorkspaceFiles.ts`:
  - `inspectPreviewForPath(absPath: string): Promise<WorkspaceFilePreview>`
  - `queryWorkspaceSpreadsheet(root: string, relative: string, req: SpreadsheetQueryRequest): Promise<SpreadsheetPageData>`
  - `readWorkspaceArchiveEntry(root: string, relative: string, entryPath: string): Promise<WorkspaceFilePreview>`
  - `querySpreadsheetAtPath(absPath: string, req: SpreadsheetQueryRequest): Promise<SpreadsheetPageData>`
  - `readArchiveEntryAtPath(absPath: string, entryPath: string): Promise<WorkspaceFilePreview>`
  - `querySqliteAtPath(absPath: string, req: SqliteQueryRequest): Promise<SqliteQueryResult>`
- Produces on `window.api.workspace`:
  - `querySpreadsheet`, `readArchiveEntry`, `pickAndOpenExternalFile`, `readExternalPreview`, `queryExternalSpreadsheet`, `queryExternalSqlite`, `readExternalArchiveEntry`, `openExternalToken`, `revealExternalToken`.

- [ ] **Step 1: Write failing tests (`tests/archive-inspector.test.cjs` and extend `tests/workspace-files-preview.test.cjs`)**

In `tests/archive-inspector.test.cjs`:
```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const { zipSync, strToU8 } = require('fflate')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('ArchiveInspector lists entries and extracts single safe entry without traversal', () => {
  const { inspectZipArchiveBytes, readZipEntryBytes } = load('src/main/services/ArchiveInspector.ts')
  const archive = zipSync({
    'docs/readme.md': strToU8('# Hello ZIP'),
    'data/items.csv': strToU8('id,name\n1,Zipply\n')
  })
  const info = inspectZipArchiveBytes(archive)
  assert.equal(info.totalEntries, 2)
  assert.ok(info.entries.some(e => e.path === 'docs/readme.md' && e.ext === 'md'))

  const entry = readZipEntryBytes(archive, 'docs/readme.md')
  assert.equal(Buffer.from(entry.bytes).toString('utf8'), '# Hello ZIP')
  assert.throws(() => readZipEntryBytes(archive, '../secret.txt'), /Недопустимый/)
  assert.throws(() => readZipEntryBytes(archive, 'missing.txt'), /не найден/)
})

test('ExternalFileRegistry isolates opaque tokens per sender WebContents', () => {
  const { ExternalFileRegistry } = load('src/main/services/ExternalFileRegistry.ts')
  const reg = new ExternalFileRegistry()
  const target = reg.register(10, 'C:/docs/report.pdf', 1200)
  assert.ok(target.token)
  assert.equal(reg.resolve(10, target.token), 'C:/docs/report.pdf')
  assert.throws(() => reg.resolve(99, target.token), /недоступен|не найден/)
  reg.clearSender(10)
  assert.throws(() => reg.resolve(10, target.token), /недоступен|не найден/)
})
```

And append to `tests/workspace-files-preview.test.cjs`:
```js
test('readWorkspacePreview decodes pdf, xlsx, docx, pptx, zip, audio, and large csv', async () => {
  const ExcelJS = require('exceljs')
  const { zipSync, strToU8 } = require('fflate')
  const { readWorkspacePreview, readWorkspaceArchiveEntry } = load('src/main/services/WorkspaceFiles.ts')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-rich-preview-'))
  try {
    fs.writeFileSync(path.join(tmp, 'sample.pdf'), '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')
    const wb = new ExcelJS.Workbook()
    wb.addWorksheet('Sheet1').addRow(['Name', 'Value'])
    fs.writeFileSync(path.join(tmp, 'book.xlsx'), Buffer.from(await wb.xlsx.writeBuffer()))
    fs.writeFileSync(path.join(tmp, 'pack.zip'), Buffer.from(zipSync({ 'hello.txt': strToU8('inside zip') })))
    fs.writeFileSync(path.join(tmp, 'tone.mp3'), Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]))
    fs.writeFileSync(path.join(tmp, 'big.csv'), 'a,b\n' + '1,2\n'.repeat(600_000))

    assert.equal((await readWorkspacePreview(tmp, 'sample.pdf')).kind, 'pdf')
    assert.equal((await readWorkspacePreview(tmp, 'book.xlsx')).kind, 'spreadsheet')
    assert.equal((await readWorkspacePreview(tmp, 'pack.zip')).kind, 'archive')
    assert.equal((await readWorkspacePreview(tmp, 'tone.mp3')).kind, 'audio')
    const bigCsv = await readWorkspacePreview(tmp, 'big.csv')
    assert.equal(bigCsv.kind, 'csv')
    assert.equal(bigCsv.truncated, true)

    const inside = await readWorkspaceArchiveEntry(tmp, 'pack.zip', 'hello.txt')
    assert.equal(inside.kind, 'text')
    assert.equal(inside.text, 'inside zip')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/archive-inspector.test.cjs tests/workspace-files-preview.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Implement `ArchiveInspector.ts`, `ExternalFileRegistry.ts`, update `DocumentUploads.ts`, `WorkspaceFiles.ts`, `WorkspaceIpcHandler.ts`, `preload/index.ts`, `preload/index.d.ts`**

Key details:
- In `WorkspaceFiles.ts`:
  - `MAX_PDF_PREVIEW_SIZE = 50_000_000`
  - `MAX_AUDIO_PREVIEW_SIZE = 50_000_000`
  - `MAX_SPREADSHEET_PREVIEW_SIZE = 30_000_000`
  - `MAX_OFFICE_PREVIEW_SIZE = 30_000_000`
  - `MAX_ARCHIVE_PREVIEW_SIZE = 50_000_000`
  - `MAX_LARGE_CSV_PREVIEW_SIZE = 20_000_000`
  - Factor out `inspectPreviewBuffer(ext: string, bytes: Buffer): Promise<WorkspaceFilePreview>` so BOTH `inspectPreviewForPath(absPath)` (files on disk) AND `readArchiveEntryPreview(archiveBytes, entryPath)` (files inside a `.zip`!) share the exact same format dispatcher with zero duplicated logic!
  - Guard `readArchiveEntryPreview` against nested-archive zip bombs (do not recursively open `.zip` inside `.zip` beyond listing metadata or reject nested recursion cleanly, and cap extracted entry size at `15 MB`).
  - For `.csv`/`.tsv`: if `stat.size <= MAX_FILE_SIZE` (2 МБ) and valid UTF-8, still return `{ kind: 'text', text, size }` (preserving editability!). If `2 МБ < stat.size <= 20 МБ`, read first `2 МБ` slice cleanly on a newline boundary and return `{ kind: 'csv', text, size: stat.size, truncated: true }`.
- In `WorkspaceIpcHandler.ts`:
  - Register `workspace:pickAndOpenExternalFile`: calls `dialog.showOpenDialog(win, { properties: ['openFile'], title: 'Открыть файл в Zipply' })`, registers path in `ExternalFileRegistry` (attached to `event.sender.id` and cleaned on `'destroyed'`), returns `{ data: ExternalFileTarget } | { canceled: true }`.
  - Register `workspace:readExternalPreview`, `workspace:queryExternalSpreadsheet`, `workspace:queryExternalSqlite`, `workspace:readExternalArchiveEntry`, `workspace:openExternalToken` (respecting `EXECUTABLE_ATTACHMENT_EXTENSIONS` -> reveal instead of execute!), `workspace:revealExternalToken`.
  - All handlers enforce `requireMainFrame(event)`.

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test tests/archive-inspector.test.cjs tests/workspace-files-preview.test.cjs && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/services/ArchiveInspector.ts src/main/services/ExternalFileRegistry.ts src/main/services/DocumentUploads.ts src/main/services/WorkspaceFiles.ts src/main/ipc/WorkspaceIpcHandler.ts src/preload/index.ts src/preload/index.d.ts tests/archive-inspector.test.cjs tests/workspace-files-preview.test.cjs
git commit -m "feat: wire pdf, spreadsheet, office, archive, audio, and external file IPC previews"
```

---

### Task 5: CSV/TSV Parser & Shared Paginated Data Table Widget

**Files:**
- Create: `src/renderer/src/viewers/csv-parser.ts`
- Create: `src/renderer/src/viewers/data-table-widget.ts`
- Create: `src/renderer/src/viewers/csv-viewer.ts`
- Modify: `src/renderer/src/workspace-sqlite-view.ts`
- Test: `tests/csv-parser.test.cjs`

**Interfaces:**
- Produces in `src/renderer/src/viewers/csv-parser.ts`:
  - `CsvDelimiter = 'auto' | ',' | ';' | '\t' | '|'`
  - `ParsedCsvTable`: `{ delimiter: ',' | ';' | '\t' | '|'; rows: string[][]; maxCols: number }`
  - `detectCsvDelimiter(sample: string): ',' | ';' | '\t' | '|'`
  - `parseCsvText(text: string, delimiter?: CsvDelimiter, maxRows?: number): ParsedCsvTable`
  - `sortCsvRows(rows: readonly string[][], colIndex: number, direction: 'asc' | 'desc'): string[][]`
- Produces in `src/renderer/src/viewers/data-table-widget.ts`:
  - `DataTableColumn`: `{ key: string; label: string; title?: string; sortable?: boolean }`
  - `DataTableCell`: `{ text: string; title?: string; isNull?: boolean; isNum?: boolean; colSpan?: number; rowSpan?: number; formula?: string }`
  - `renderDataTable(host: HTMLElement, opts: { columns: DataTableColumn[]; rows: DataTableCell[][]; showRowNumbers?: boolean; rowNumberOffset?: number; sort?: { col: number; dir: 'asc' | 'desc' } | null; onSort?: (colIndex: number) => void; emptyText?: string }): void`

- [ ] **Step 1: Write failing test `tests/csv-parser.test.cjs`**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('csv-parser detects delimiters, handles RFC-4180 quotes/newlines, and sorts numerically', () => {
  const { detectCsvDelimiter, parseCsvText, sortCsvRows } = load('src/renderer/src/viewers/csv-parser.ts')
  assert.equal(detectCsvDelimiter('name;age;city\nAlice;30;Moscow\n'), ';')
  assert.equal(detectCsvDelimiter('a\tb\tc\n1\t2\t3\n'), '\t')

  const parsed = parseCsvText('\uFEFFname,note,score\r\n"Doe, John","Line 1\n""Line 2""",10\r\nAlice,Ok,2\r\n', 'auto')
  assert.equal(parsed.delimiter, ',')
  assert.equal(parsed.maxCols, 3)
  assert.deepEqual(parsed.rows[1], ['Doe, John', 'Line 1\n"Line 2"', '10'])

  const body = parsed.rows.slice(1)
  const sortedAsc = sortCsvRows(body, 2, 'asc')
  assert.equal(sortedAsc[0][0], 'Alice')
  assert.equal(sortedAsc[1][0], 'Doe, John')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/csv-parser.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Implement `csv-parser.ts`, `data-table-widget.ts`, `csv-viewer.ts`, and refactor `workspace-sqlite-view.ts` to use `renderDataTable`**

Details for `csv-viewer.ts`:
- Top toolbar: delimiter select (`Авто`, `,`, `;`, `Tab`, `|`), `"Заголовки"` toggle button (treat row 0 as headers vs `Col 1..N`), search input (live filter across all columns), pagination (`‹` / `›`, 200 rows/page), and row/col stats badge (`1–200 из 1 540 · 12 кол.`).
- Clicking column header sorts ascending → descending → unsorted.
- Uses `renderDataTable` with `.ws-sql-table` styles so SQLite, CSV, and XLSX share one unified dark table design.

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test tests/csv-parser.test.cjs && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/viewers/csv-parser.ts src/renderer/src/viewers/data-table-widget.ts src/renderer/src/viewers/csv-viewer.ts src/renderer/src/workspace-sqlite-view.ts tests/csv-parser.test.cjs
git commit -m "feat: add RFC-4180 CSV/TSV viewer and shared data table widget"
```

---

### Task 6: Spreadsheet Viewer (`XLSX`, `XLSM`, `ODS`) & PDF Viewer (`pdfjs-dist@4.10.38`)

**Files:**
- Create: `src/renderer/src/viewers/spreadsheet-viewer.ts`
- Create: `src/renderer/src/viewers/pdf-viewer.ts`

**Interfaces:**
- Produces in `src/renderer/src/viewers/spreadsheet-viewer.ts`:
  - `renderWorkspaceSpreadsheetViewer(body: HTMLElement, opts: { data: Extract<WorkspaceFilePreview, { kind: 'spreadsheet' }>; queryPage: (req: SpreadsheetQueryRequest) => Promise<WorkspaceFilesResult<SpreadsheetPageData>>; isDestroyed: () => boolean }): { destroy: () => void }`
- Produces in `src/renderer/src/viewers/pdf-viewer.ts`:
  - `renderWorkspacePdfViewer(body: HTMLElement, opts: { bytes: Uint8Array; size: number; fallbackText?: string; isDestroyed: () => boolean }): { destroy: () => void }`

- [ ] **Step 1: Implement `spreadsheet-viewer.ts`**

- Sheet switcher chips strip (`.ws-sql-tables` horizontal wheel-scrollable bar showing `sheet.name` + `rowCount` badge).
- Toolbar with live search input (`queryPage({ sheet, search, offset: 0, limit: 200 })` debounced 220ms) and pagination (`‹` / `›`, `1–200 из totalRows · elapsedMs мс`).
- Renders `renderDataTable` with Excel column letters (`A, B, C...`) + row index column (`1, 2, 3...`), merged cells (`colSpan`/`rowSpan` hiding shadowed cells), and formula indicator/tooltip (`title="=SUM(B2:B10)"` + subtle `fx` badge).
- Cleanly passes `queryPage` callback so it works identically for workspace files, external token files, and archive/in-memory files!

- [ ] **Step 2: Implement `pdf-viewer.ts`**

- Configure `pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href` (using Vite asset URL under `'self'`).
- Load `pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false, useSystemFonts: true })` (if worker fails in a strict environment, fallback gracefully to `fallbackText` or `TextLayer`-less text banner so it never crashes!).
- Toolbar:
  - Page navigation: `‹`, editable page number input (`1` / `N`), `›`.
  - Zoom controls: `−`, zoom preset (`По ширине` / `75%`..`250%`), `+`.
  - In-document search input (counts matches across extracted page texts and jumps to matching page).
  - `"Копировать текст"` button (extracts document text to clipboard).
- Viewport:
  - Scrollable `.ws-pdf-pages` container creating lightweight page placeholder slots sized to each page's viewport aspect ratio, using `IntersectionObserver` (root: viewport, `rootMargin: '300px 0px'`) to render `<canvas>` at `window.devicePixelRatio` + selectable `pdfjsLib.TextLayer` only for visible/nearby pages, and cancelling off-screen render tasks cleanly!
  - `destroy()` cancels active `RenderTask`s, disconnects `IntersectionObserver` & `ResizeObserver`, and calls `pdfDoc.destroy()`.

- [ ] **Step 3: Run typecheck & Vite build to verify `pdfjs-dist` worker bundling**

Run: `npm run typecheck && npm run build`
Expected: PASS, worker asset emitted under `out/renderer/assets/`.

- [ ] **Step 4: Commit**

```bash
git add src/renderer/src/viewers/spreadsheet-viewer.ts src/renderer/src/viewers/pdf-viewer.ts
git commit -m "feat: add interactive XLSX/ODS spreadsheet and PDF.js viewers"
```

---

### Task 7: Rich Document, Presentation, Notebook, Archive, Audio & SVG Viewers

**Files:**
- Create: `src/renderer/src/viewers/document-viewer.ts`
- Create: `src/renderer/src/viewers/notebook-viewer.ts`
- Create: `src/renderer/src/viewers/archive-viewer.ts`
- Create: `src/renderer/src/viewers/audio-player.ts`
- Create: `src/renderer/src/viewers/svg-viewer.ts`

**Interfaces:**
- Produces in `document-viewer.ts`:
  - `renderWorkspaceDocumentViewer(body: HTMLElement, opts: { data: Extract<WorkspaceFilePreview, { kind: 'docx' }>; objectUrls: string[]; onOpenExternal?: () => void }): void`
  - `renderWorkspacePptxViewer(body: HTMLElement, opts: { data: Extract<WorkspaceFilePreview, { kind: 'pptx' }>; objectUrls: string[] }): void`
- Produces in `notebook-viewer.ts`:
  - `renderWorkspaceNotebookViewer(body: HTMLElement, opts: { text: string; objectUrls: string[] }): void`
- Produces in `archive-viewer.ts`:
  - `renderWorkspaceArchiveViewer(body: HTMLElement, opts: { data: Extract<WorkspaceFilePreview, { kind: 'archive' }>; onPreviewEntry: (entryPath: string) => Promise<WorkspaceFilesResult<WorkspaceFilePreview>>; isDestroyed: () => boolean }): { destroy: () => void }`
- Produces in `audio-player.ts`:
  - `renderWorkspaceAudioPlayer(body: HTMLElement, opts: { mime: string; bytes: Uint8Array; size: number; name: string; objectUrls: string[] }): { destroy: () => void }`
- Produces in `svg-viewer.ts`:
  - `renderWorkspaceSvgViewer(body: HTMLElement, opts: { text: string; objectUrls: string[] }): void`

- [ ] **Step 1: Implement `document-viewer.ts` (DOCX/ODT/RTF/DOC + PPTX)**

- **DOCX/ODT/RTF/DOC**:
  - Top bar: `"Документ / Текст"` segmented switch, stats (`N слов · N абзацев`), optional `"Содержание"` popover/drawer when `headings.length >= 2` (clicking heading scrolls smoothly to `#doc-h-N`), `"Копировать текст"` button.
  - Warning banner if `data.warning` is set (e.g. legacy `.doc` with button `"Открыть в программе ОС"`).
  - Replace `zipply-embedded://<id>` inside sanitized HTML via DOMParser / `template.content` walk (NEVER trusting unvalidated strings) with `blob:` URLs from `data.images`, pushing each URL to `opts.objectUrls`.
  - Wrap tables in `.md-table-scroll.zipply-scroll` for clean horizontal scroll inside `#141414` dark surface.
- **PPTX**:
  - Top bar: slide counter (`Слайд 1 из N`), Prev/Next buttons, slide filmstrip pills.
  - Renders each slide card (`.ws-pptx-slide`) in a vertical deck with slide number badge, title, formatted bullet lines, tables, embedded slide images (`blob:` URLs), and collapsible `"Заметки докладчика"` when `notes` is non-empty.

- [ ] **Step 2: Implement `notebook-viewer.ts` (`.ipynb`)**

- Safely parses notebook JSON (`cells[]`). On malformed JSON, renders clear notice + raw fallback.
- For each cell:
  - `markdown`: renders via `renderMarkdown(source)` (already supports `katex`, tables, tasklists, code fences!) + `handleMarkdownClick`.
  - `code`: renders `hljs.highlight(..., { language })` (language from `metadata.kernelspec.language` or `'python'`) with `[In N]` gutter badge and copy button.
  - `outputs`: renders `stream` (`stdout`/`stderr`), `error` (ANSI stripped via `ansiToPlainText` + red error frame), and `data` (`image/png`, `image/jpeg`, `image/webp`, `image/svg+xml` decoded from base64 to `Uint8Array` -> `blob:` URL in `objectUrls`, plus `text/plain`).

- [ ] **Step 3: Implement `archive-viewer.ts` (`.zip`)**

- Top bar: search input + archive summary (`записей · размер · сжатие %`).
- Entry list sorted folders-first, then path alphabetically, with `renderPathBadgeIcon(entry.name)` and formatted compressed/uncompressed sizes.
- Clicking any file entry calls `opts.onPreviewEntry(entry.path)` and switches to an inline sub-view with `"← Назад к архиву"` breadcrumb + nested preview renderer (code/text/markdown/CSV/image/PDF/SVG/audio/SQLite/DOCX/XLSX)!

- [ ] **Step 4: Implement `audio-player.ts` and `svg-viewer.ts`**

- `audio-player.ts`: creates `blob:` URL from `bytes` (`objectUrls.push(url)`), mounts `<audio>` + custom Zipply dark card matching `.media-lightbox-player-bar` (Play/Pause SVG icon, seek slider with `--seek-progress` in `--accent`, `0:00 / 3:42` tabular timecode, mute + volume slider, `1× / 1.25× / 1.5× / 2×` speed cycle, file format + size metadata, and optional canvas bar waveform sampled via `AudioContext.decodeAudioData` for files `<= 15 MB`). Cleanup pauses audio & revokes URL on `destroy()`.
- `svg-viewer.ts`: creates `blob:` URL (`new Blob([text], { type: 'image/svg+xml' })`), renders `<img>` (never inline `<svg>` in DOM to guarantee zero XSS!) inside a toggleable backdrop (`Тёмный` / `Сетка` / `Светлый`) with zoom (`−`, `Вписать`, `+`).

- [ ] **Step 5: Run typecheck**

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/renderer/src/viewers/document-viewer.ts src/renderer/src/viewers/notebook-viewer.ts src/renderer/src/viewers/archive-viewer.ts src/renderer/src/viewers/audio-player.ts src/renderer/src/viewers/svg-viewer.ts
git commit -m "feat: add docx/pptx, notebook, zip archive, audio, and svg viewers"
```

---

### Task 8: Universal Preview Modal, Browser/Demo Decoder & File-Type Icons

**Files:**
- Create: `src/renderer/src/viewers/browser-preview-decoder.ts`
- Create: `src/renderer/src/viewers/universal-preview-modal.ts`
- Create: `src/renderer/src/assets/file-type-icons/csv.svg`
- Create: `src/renderer/src/assets/file-type-icons/xlsx.svg`
- Create: `src/renderer/src/assets/file-type-icons/docx.svg`
- Create: `src/renderer/src/assets/file-type-icons/pptx.svg`
- Create: `src/renderer/src/assets/file-type-icons/zip.svg`
- Create: `src/renderer/src/assets/file-type-icons/audio.svg`
- Create: `src/renderer/src/assets/file-type-icons/ipynb.svg`
- Modify: `src/renderer/src/file-icons.ts:1-17,134-176`

**Interfaces:**
- Produces in `src/renderer/src/viewers/browser-preview-decoder.ts`:
  - `buildLocalPreviewFromBytes(name: string, bytes: Uint8Array, mime?: string): Promise<WorkspaceFilePreview>` (handles PDF, CSV/TSV, SVG, IPYNB, text/code, images, video, audio, and ZIP via `fflate` in browser/demo mode without Electron!).
- Produces in `src/renderer/src/viewers/universal-preview-modal.ts`:
  - `openUniversalPreviewModal(opts: { title: string; filePath?: string; preview?: WorkspaceFilePreview; loadPreview?: () => Promise<WorkspaceFilesResult<WorkspaceFilePreview>>; querySpreadsheet?: (req: SpreadsheetQueryRequest) => Promise<WorkspaceFilesResult<SpreadsheetPageData>>; querySqlite?: (req: SqliteQueryRequest) => Promise<WorkspaceFilesResult<SqliteQueryResult>>; readArchiveEntry?: (entryPath: string) => Promise<WorkspaceFilesResult<WorkspaceFilePreview>>; onOpenExternal?: () => void; onReveal?: () => void }): { close: () => void }`

- [ ] **Step 1: Add crisp SVG file-type icons & register in `src/renderer/src/file-icons.ts`**

Create 48×48 rounded badge SVGs in `src/renderer/src/assets/file-type-icons/` following `pdf.svg`/`sqlite.svg` geometry:
- `csv.svg` / `xlsx.svg` (emerald green `#22A861` / `#147A43`)
- `docx.svg` (blue `#2F7CF6` / `#1554C4`)
- `pptx.svg` (coral orange `#EE6C3B` / `#C4481F`)
- `zip.svg` (amber `#D99B26` / `#A76E0F`)
- `audio.svg` (violet `#8B5CF6` / `#6134D1`)
- `ipynb.svg` (warm orange `#F37626` / `#C4500B`)
Update `src/renderer/src/file-icons.ts` with `import.meta.glob('./assets/file-type-icons/*.svg', ...)` mapping `csv`/`tsv`, `xlsx`/`xlsm`/`ods`, `docx`/`doc`/`odt`/`rtf`, `pptx`, `zip`, `mp3`/`wav`/`ogg`/`flac`/`m4a`/`aac`/`opus`/`weba`, `ipynb`.

- [ ] **Step 2: Implement `browser-preview-decoder.ts` and `universal-preview-modal.ts`**

- `universal-preview-modal.ts` creates `<dialog class="media-lightbox doc-lightbox">` with `.media-lightbox-bar` header (file badge icon, title, `"Открыть в программе ОС"` button when `onOpenExternal` provided, `"Показать в папке"` button when `onReveal` provided, close `×`), Escape / backdrop click closing, and mounts any viewer (`pdf-viewer`, `csv-viewer`, `spreadsheet-viewer`, `document-viewer`, `notebook-viewer`, `archive-viewer`, `audio-player`, `svg-viewer`, `workspace-sqlite-view`, Markdown / syntax-highlighted code).
- `browser-preview-decoder.ts` parses raw `Uint8Array` directly in browser/demo mode (and before upload completes in composer) for PDF, CSV, IPYNB, SVG, ZIP (using `fflate`), Audio, Video, Image, Text.

- [ ] **Step 3: Run typecheck & build**

Run: `npm run typecheck && npm run build`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/renderer/src/assets/file-type-icons src/renderer/src/file-icons.ts src/renderer/src/viewers/browser-preview-decoder.ts src/renderer/src/viewers/universal-preview-modal.ts
git commit -m "feat: add file-type icons, browser preview decoder, and universal preview modal"
```

---

### Task 9: Wire Right Panel («Файлы» + «Открыть файл…»), Chat Cards & Composer Previews

**Files:**
- Modify: `src/renderer/src/services/workspaceContext.ts:9,67-89`
- Modify: `src/renderer/src/workspace-diff-view.ts`
- Modify: `src/renderer/src/workspace-files-view.ts`
- Modify: `src/renderer/src/chat-timeline.ts:236-254,332-356,723-726`
- Modify: `src/renderer/src/composer-segments.ts:14-36`
- Modify: `src/renderer/src/composer-editor.ts:35-41,301-359`
- Modify: `src/renderer/src/composer.ts:107-126,933-945`
- Modify: `src/renderer/src/assets/workspace-panel.css`
- Modify: `src/renderer/src/assets/chat.css`

**Interfaces:**
- Produces in `src/renderer/src/services/workspaceContext.ts`:
  - `WorkspaceOpenFileRequest`: `{ filePath: string; displayName?: string; externalToken?: string }`
  - `requestOpenWorkspaceFile(target: string | WorkspaceOpenFileRequest): void`
  - `consumePendingOpenWorkspaceFile(): WorkspaceOpenFileRequest | null`
  - `subscribeOpenWorkspaceFile(listener: (req: WorkspaceOpenFileRequest) => void): () => void`

- [ ] **Step 1: Update `workspaceContext.ts` and `workspace-files-view.ts`**

- Update `requestOpenWorkspaceFile` backward-compatibly so `requestOpenWorkspaceFile('foo.ts')` continues to work everywhere, while `{ filePath: '.zipply/uploads/...', displayName: 'Report.pdf' }` and `{ filePath: 'Report.pdf', externalToken: 'tok_...' }` are supported cleanly!
- In `workspace-files-view.ts`:
  - Add `"Открыть файл…"` button in `.ws-subtabs-tools` (calls `window.api.workspace.pickAndOpenExternalFile()`, and on `{ data }` opens it immediately via `openExternalFile(data)`).
  - Support `openFileRequest` with `displayName` and `externalToken`, passing them to `mountWorkspaceFileViewer`.

- [ ] **Step 2: Update `workspace-diff-view.ts`**

- Add optional `displayName?: string` and `externalToken?: string` to `WorkspaceFileViewerOptions`.
- Display `opts.displayName ?? opts.filePath.replace(/\\/g, '/')` in `.ws-viewer-path`.
- Route every `previewData.kind` + rich-text subtypes:
  - `pdf` -> `renderWorkspacePdfViewer`
  - `spreadsheet` -> `renderWorkspaceSpreadsheetViewer` (using `queryExternalSpreadsheet` if `externalToken` else `querySpreadsheet`)
  - `docx` -> `renderWorkspaceDocumentViewer`
  - `pptx` -> `renderWorkspacePptxViewer`
  - `archive` -> `renderWorkspaceArchiveViewer` (with inline nested preview modal/sub-view!)
  - `audio` -> `renderWorkspaceAudioPlayer`
  - `csv` (large read-only CSV) OR `text` on `.csv`/`.tsv` -> `renderWorkspaceCsvViewer` when mode is `'formatted'` (`Таблица / Raw` segmented toggle in header + `Edit` still available when `kind === 'text'`)
  - `text` on `.ipynb` -> `renderWorkspaceNotebookViewer` when mode is `'formatted'` (`Блокнот / Raw` toggle + `Edit` still available)
  - `text` on `.svg` -> `renderWorkspaceSvgViewer` when mode is `'formatted'` (`Превью / Код` toggle + `Edit` still available)
  - `sqlite` -> `renderWorkspaceSqliteViewer` (using `queryExternalSqlite` when `externalToken` is set)
- Add `"На весь экран"` (`icon-preview`) button in header to pop current file into `openUniversalPreviewModal`, plus `"Открыть в программе ОС"` and `"Показать в проводнике"` buttons.

- [ ] **Step 3: Update `chat-timeline.ts`, `composer-segments.ts`, `composer-editor.ts`, `composer.ts`**

- `composer-segments.ts`: add `AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus', 'weba'])` to `inferClientAttachmentKind`.
- `chat-timeline.ts`:
  - In `openUserAttachmentFile(att, folderPath, mode)`:
    - When `mode === 'workspace'`: if `window.api?.workspace?.readPreview` and `folderPath` exist, call `requestOpenWorkspaceFile({ filePath: att.path, displayName: att.name })` for **both** workspace files AND `.zipply/uploads/...` files!
    - When in browser/demo mode (no `window.api?.workspace?.readPreview`), if `previewUrls` or `rawBytes` exist (cache `previewBytes` alongside `previewUrls` or fetch blob URL), decode with `buildLocalPreviewFromBytes(att.name, bytes, att.mime)` and open `openUniversalPreviewModal(...)`! Otherwise fall back to `openApi(..., 'open')`.
  - In `.chat-file-card` context menu (`chat-timeline.ts:333`): always include `"Открыть в приложении"` (opens in-app), `"Открыть в программе ОС"` (`external`), and `"Показать в папке"` (`reveal`).
- `composer-editor.ts` & `composer.ts`:
  - Add `onOpenAttachment?: (itemId: string) => void` option to `createComposerEditor`.
  - Allow `dblclick` (and an optional hover preview icon button) on non-media `.composer-file` cards to call `onOpenAttachment(item.id)`.
  - In `composer.ts`: keep `file?: File` or `rawBytes?: Uint8Array` on `ComposerAttachmentItem` so `onOpenAttachment` loads `buildLocalPreviewFromBytes` (or `readPreview` if already uploaded to `.zipply/uploads/`) and opens `openUniversalPreviewModal` right before sending!
  - Important: preserve the exact DOM rule for `.composer-file` (still only one `.composer-file-remove` button per card, incremental add/remove without `replaceChildren`).

- [ ] **Step 4: Add CSS in `workspace-panel.css` and `chat.css`**

Style `.ws-pdf-*`, `.ws-doc-*`, `.ws-pptx-*`, `.ws-nb-*`, `.ws-zip-*`, `.ws-audio-*`, `.ws-svg-*`, and `.doc-lightbox` strictly following `DESIGN.md` (`#141414`, `#171717`, `#202020`, `#303030`, `--accent`, tabular-nums, responsive narrow layout, `prefers-reduced-motion: reduce`).

- [ ] **Step 5: Run unit tests, typecheck, and build**

Run: `npm run typecheck && npm test && npm run build`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/renderer/src/services/workspaceContext.ts src/renderer/src/workspace-diff-view.ts src/renderer/src/workspace-files-view.ts src/renderer/src/chat-timeline.ts src/renderer/src/composer-segments.ts src/renderer/src/composer-editor.ts src/renderer/src/composer.ts src/renderer/src/assets/workspace-panel.css src/renderer/src/assets/chat.css
git commit -m "feat: integrate in-app viewers across Files tab, external picker, chat cards, and composer"
```

---

### Task 10: End-to-End Playwright Verification & Final Checks

**Files:**
- Modify: `tests/e2e/demo-renderer.test.cjs`

- [ ] **Step 1: Add E2E tests in `tests/e2e/demo-renderer.test.cjs`**

Add `rendererTest` cases using `page.addInitScript(...)` mocking `window.api.workspace` (matching the existing `MediaDB` test at line 3234 of `tests/e2e/demo-renderer.test.cjs`):
```js
rendererTest('Files panel opens pdf, csv, xlsx, docx, pptx, ipynb, zip, audio, svg, and external files in-app', async page => {
  // Stub window.api.workspace with listFiles, readPreview, querySpreadsheet, readArchiveEntry, pickAndOpenExternalFile, readExternalPreview
  // Verify:
  // 1. Clicking 'report.csv' mounts .ws-sql-table and toggles 'Таблица' <-> 'Raw'
  // 2. Clicking 'sheet.xlsx' mounts sheet chips (.ws-sql-table-chip) and switches sheets via querySpreadsheet
  // 3. Clicking 'doc.docx' mounts .ws-doc-page and toggles 'Документ' <-> 'Текст'
  // 4. Clicking 'slides.pptx' mounts .ws-pptx-slide cards and speaker notes toggle
  // 5. Clicking 'manual.pdf' mounts .ws-pdf-toolbar and page readout
  // 6. Clicking 'notebook.ipynb' mounts .ws-nb-cell blocks and toggles 'Блокнот' <-> 'Raw'
  // 7. Clicking 'bundle.zip' mounts .ws-zip-list and opens nested entry preview via readArchiveEntry
  // 8. Clicking 'track.mp3' mounts .ws-audio-player with blob: <audio> src
  // 9. Clicking 'logo.svg' mounts .ws-svg-preview <img> with blob: src and toggles 'Код'
  // 10. Clicking 'Открыть файл…' calls pickAndOpenExternalFile and displays external file name
})

rendererTest('chat file cards and composer attachments open inside Zipply by default', async page => {
  // 1. Attach 'table.csv' via #composer-file-input, dblclick .composer-file -> assert .doc-lightbox .ws-sql-table visible
  // 2. Send message with saved '.zipply/uploads/<uuid>.pdf', click .chat-file-card ->
  //    assert readPreview called for '.zipply/uploads/<uuid>.pdf' and openAttachment('open') NOT called;
  //    assert .ws-viewer-path displays original att.name
  // 3. Right-click .chat-file-card -> click 'Открыть в программе ОС' -> assert openAttachment(..., 'open') called
})
```
(When writing Step 1 in `tests/e2e/demo-renderer.test.cjs`, implement full `page.addInitScript` fixtures with valid PNG/PDF/CSV/DOCX/XLSX/PPTX/IPYNB/ZIP/MP3/SVG payloads.)

- [ ] **Step 2: Run full verification suite**

Run:
```bash
npm run typecheck
npm test
npm run build
npm run test:e2e
```
Expected: All typechecks, unit tests, production build, and Playwright E2E tests PASS with zero `pageerror`s!

- [ ] **Step 3: Final commit**

```bash
git add tests/e2e/demo-renderer.test.cjs
git commit -m "test: add E2E coverage for in-app document, spreadsheet, PDF, archive, and audio viewers"
```
