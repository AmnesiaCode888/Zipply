# Attachments, Inline Chips, AI Reading & Media Viewer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver end-to-end support for photo and arbitrary file attachments across Zipply: inline chip editor + top attachment tray in the composer, Windows/OS clipboard & Drag-and-Drop ingestion, universal file/image storage & AI reading (`ReadFileTool` + `AttachmentResolver`), multimodal context-aware prompt assembly (including `steer` and empty-text sends), messenger-style chat bubbles with persistence/revert, and an interactive zoom/pan photo Lightbox.

**Architecture:** Shared contracts live in `src/shared/attachments.ts`, extending `agentEvents.ts`, `chatSession.ts`, and `chatValidation.ts`. Backend services (`ImageUploads.ts`, `DocumentUploads.ts`, `ChatArchive.ts`, `AttachmentResolver.ts`, `ReadFileTool.ts`, `ContextCompactor.ts`, `messageSanitizer.ts`, `WorkspaceIpcHandler.ts`, `AgentIpcHandler.ts`, `AgentRunService.ts`, `AgentRunner.ts`) handle universal uploads up to 50 MB, Electron `nativeImage` normalization/downscaling up to 20 MB, SQLite/ZIP/UTF-8/document extraction, and multimodal `steer`. Renderer modules (`attachment-viewer.ts`, `composer-editor.ts`, `composer.ts`, `composer-actions.ts`, `composer-voice.ts`, `chat-timeline.ts`, `chat-live.ts`, `chat-demo.ts`, `chatPersistence.ts`, `message-actions.ts`) implement the `contenteditable="plaintext-only"` inline-chip editor, top tray, CSP-safe `blob:` previews, Lightbox viewer, and session persistence.

**Tech Stack:** TypeScript, Electron (`ipcMain`, `nativeImage`, `clipboard`, `shell`), `pdf-parse`, `mammoth`, `exceljs`, `fflate`, `sql.js`, Node `node:test`, `esbuild`, Playwright (`playwright-core`).

**Spec:** `docs/superpowers/specs/2026-12-04-attachments-and-media-design.md`

## Global Constraints
- Follow `DESIGN.md`: `#101010` background, `#171717` / `#202020` / `#1c1c1c` panels/cards, `#242424` (`--control-surface`) composer, `#303030` (`--outline`) strokes, dynamic `--accent` (`#0088ff` default), and `cubic-bezier(0.36, 0.04, 0.25, 1)` directional animations disabled under `prefers-reduced-motion: reduce`.
- Preserve CSP in `src/renderer/index.html` (`img-src 'self' https: blob:`): never inject `data:` URLs into renderer `<img>` elements; load uploaded images via `blob:` URLs from `readAttachmentBytes` / `readImage` bytes or local `File` blobs.
- Preserve existing DOM selectors, properties, and behavior expected by E2E tests:
  - `.composer-input` supports Playwright `.fill(...)`, `.placeholder` property + `placeholder` attribute, `.focus()`, `scrollHeight > clientHeight` scrolling, and `Enter` submit / `Shift+Enter` newline.
  - `.composer-attachments` uses `.composer-file` cards with exactly one `<button class="composer-file-remove">` per card and incremental DOM insert/remove (no full-list `replaceChildren` when deleting a single card) so neighbor `.composer-file-remove` focus and element identity are preserved.
- File size limits: 50 MB for arbitrary attachments, 20 MB for vision images (normalized/downscaled when needed).
- Preserve backward compatibility for existing `zipply-upload:`, `zipply-workspace:`, and `zipply-document:` references and existing test suites.

---

### Task 1: Shared Attachment Contracts, Validation & Session Schema

**Files:**
- Create: `src/shared/attachments.ts`
- Modify: `src/shared/agentEvents.ts`
- Modify: `src/shared/chatSession.ts`
- Modify: `src/shared/chatValidation.ts`
- Modify: `src/renderer/src/types/chat.ts`
- Test: `tests/attachments-contracts.test.cjs`

**Interfaces:**
- Produces in `src/shared/attachments.ts`:
  - `AttachmentKind = 'image' | 'document' | 'text' | 'sqlite' | 'archive' | 'binary'`
  - `ChatAttachment`: `{ id: string; name: string; path: string; kind: AttachmentKind; mime?: string; size?: number; width?: number; height?: number }`
  - `UserMessageSegment`: `{ type: 'text'; text: string } | { type: 'attachment'; attachmentId: string }`
  - `AgentContentPart`: `{ type: string; text?: string; image_url?: { url: string } }`
  - `UPLOAD_RELATIVE_PATH_PATTERN` matching `.zipply/uploads/<uuid>` with optional safe extension (`.[a-z0-9]{1,16}`)
  - `isSafeUploadRelativePath(value: unknown): value is string`
  - `isChatAttachment(value: unknown): value is ChatAttachment`
  - `isUserMessageSegment(value: unknown): value is UserMessageSegment`
  - `summarizeAttachmentsForTitle(attachments: readonly Pick<ChatAttachment, 'name' | 'kind'>[]): string`
- Produces in `src/shared/agentEvents.ts`:
  - `AgentSteerPayload`: `string | { text: string; contentParts?: AgentContentPart[] }`
- Produces in `src/shared/chatSession.ts`:
  - `PersistedChatMessage.attachments?: ChatAttachment[]`, `PersistedChatMessage.segments?: UserMessageSegment[]`

- [ ] **Step 1: Write failing test (`tests/attachments-contracts.test.cjs`)**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const result = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('attachment path validation accepts arbitrary safe extensions and blocks traversal', () => {
  const { isSafeUploadRelativePath, isChatAttachment, summarizeAttachmentsForTitle } = load('src/shared/attachments.ts')
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/12345678-1234-1234-1234-123456789012.ts'), true)
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/12345678-1234-1234-1234-123456789012.sqlite3'), true)
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/12345678-1234-1234-1234-123456789012'), true)
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/12345678-1234-1234-1234-123456789012.png'), true)
  assert.equal(isSafeUploadRelativePath('../secret.txt'), false)
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/../../x.png'), false)

  assert.equal(isChatAttachment({
    id: 'att-1',
    name: 'archive.zip',
    path: '.zipply/uploads/12345678-1234-1234-1234-123456789012.zip',
    kind: 'archive',
    size: 420
  }), true)

  assert.match(summarizeAttachmentsForTitle([{ name: 'cat.png', kind: 'image' }, { name: 'app.ts', kind: 'text' }]), /cat\.png/)
})

test('chatValidation accepts messages with arbitrary attachments, segments, and empty text', () => {
  const { isValidChatSessions } = load('src/shared/chatValidation.ts')
  const valid = isValidChatSessions([{
    id: 'chat-1',
    title: 'Files',
    createdAt: 1,
    updatedAt: 2,
    messages: [{
      id: 'm1',
      role: 'user',
      content: '',
      attachments: [{
        id: 'att-1',
        name: 'schema.sqlite',
        path: '.zipply/uploads/12345678-1234-1234-1234-123456789012.sqlite',
        kind: 'sqlite',
        size: 1024
      }],
      segments: [
        { type: 'text', text: 'Проверь ' },
        { type: 'attachment', attachmentId: 'att-1' }
      ]
    }]
  }])
  assert.equal(valid, true)
})
```

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/attachments-contracts.test.cjs`
Expected: FAIL (`Could not resolve "src/shared/attachments.ts"`).

- [ ] **Step 3: Implement `src/shared/attachments.ts` and update `agentEvents.ts`, `chatSession.ts`, `chatValidation.ts`, `src/renderer/src/types/chat.ts`**

Create `src/shared/attachments.ts` with `AttachmentKind`, `ChatAttachment`, `UserMessageSegment`, `AgentContentPart`, `UPLOAD_RELATIVE_PATH_PATTERN` (`/^\.zipply\/uploads\/[a-f0-9-]{36}(?:\.[a-z0-9]{1,16})?$/i`), `ATTACHMENT_KINDS`, `isSafeUploadRelativePath`, `isChatAttachment`, `isUserMessageSegment`, `normalizeAttachmentId`, and `summarizeAttachmentsForTitle`.
Update `src/shared/agentEvents.ts` to reuse `AgentContentPart` and export `AgentSteerPayload`.
Update `src/shared/chatSession.ts` to add `attachments?: ChatAttachment[]` and `segments?: UserMessageSegment[]` on `PersistedChatMessage`.
Update `src/shared/chatValidation.ts` `isMessage`:
- Validate `attachments` using `isChatAttachment` (also keeping legacy `{ name, path }` items without `id`/`kind` valid via a backward-compat guard for `.zipply/uploads/<uuid>...`).
- Validate `segments` as array of `isUserMessageSegment`.
Update `src/renderer/src/types/chat.ts` to align `ImageAttachment` / `ChatAttachment`.

- [ ] **Step 4: Run test & typecheck**

Run: `node --test tests/attachments-contracts.test.cjs tests/chat-archive.test.cjs && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/attachments.ts src/shared/agentEvents.ts src/shared/chatSession.ts src/shared/chatValidation.ts src/renderer/src/types/chat.ts tests/attachments-contracts.test.cjs
git commit -m "feat: add shared attachment contracts, segments, and validation"
```

---

### Task 2: Universal Attachment Storage, Image Normalization & ChatArchive Support

**Files:**
- Modify: `src/main/services/ImageUploads.ts`
- Modify: `src/main/services/DocumentUploads.ts`
- Modify: `src/main/services/ChatArchive.ts`
- Test: `tests/attachments-storage.test.cjs`
- Test: `tests/chat-archive.test.cjs`

**Interfaces:**
- Consumes: `ChatAttachment`, `AttachmentKind`, `isSafeUploadRelativePath` from `src/shared/attachments.ts`; `inspectSqliteBytes` from `src/main/services/SqliteInspector.ts`
- Produces in `src/main/services/ImageUploads.ts`:
  - Keeps `saveImage`, `readImage`, `readWorkspaceImage`
  - `IMAGE_EXTENSION_MIME_MAP`, `detectImageMime(bytes: Buffer): { mime: string; extension: string } | null`
  - `normalizeImageForModel(bytes: Buffer, extOrName?: string, maxBytes?: number): { mime: string; bytes: Buffer; width?: number; height?: number }` (uses Electron `nativeImage` dynamically when available to convert BMP/ICO or oversized PNG/JPEG/WebP down to <= `maxBytes`; pure Node fallback for PNG/JPEG/GIF/WebP magic bytes)
  - `readImageRaw(workspace: string, relativePath: string): Promise<{ bytes: Buffer; mime: string }>`
- Produces in `src/main/services/DocumentUploads.ts`:
  - `MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024`
  - `saveAttachment(workspace: string, name: string, input: Uint8Array): Promise<ChatAttachment>`
  - `deleteUploadedFile(workspace: string, relativePath: string): Promise<boolean>`
  - `readUploadedFileBytes(workspace: string, relativePath: string): Promise<{ bytes: Buffer; mime: string; kind: AttachmentKind }>`
  - `extractDocumentBytes(extInput: string, bytes: Buffer, displayName?: string, relativePath?: string): Promise<string>` (handles PDF + scan-PDF fallback metadata, DOCX, XLSX, IPYNB, SQLite tables via `inspectSqliteBytes`, ZIP listing via `fflate`, UTF-8 text/code/SVG, and structured metadata for unknown binaries)
  - `extractDocument(workspace: string, relativePath: string): Promise<string>`
  - Keeps `saveDocument` and `readDocumentBytes` working cleanly (with `saveDocument` delegating or preserving behavior for any arbitrary safe file while keeping traversal checks).

- [ ] **Step 1: Write failing tests (`tests/attachments-storage.test.cjs` & extend `tests/chat-archive.test.cjs`)**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { zipSync, strToU8 } = require('fflate')

function load(file) {
  const result = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

test('saveAttachment accepts code, archives, binary files, and images up to limits', async () => {
  const { saveAttachment, extractDocument, deleteUploadedFile, readUploadedFileBytes } = load('src/main/services/DocumentUploads.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-att-'))
  try {
    const tsAtt = await saveAttachment(dir, 'main.ts', Buffer.from('export const x = 42\n'))
    assert.equal(tsAtt.kind, 'text')
    assert.equal(tsAtt.name, 'main.ts')
    assert.match(tsAtt.path, /^\.zipply\/uploads\/[a-f0-9-]{36}\.ts$/)
    assert.match(await extractDocument(dir, tsAtt.path), /export const x = 42/)

    const zipBytes = zipSync({ 'src/index.ts': strToU8('console.log(1)'), 'README.md': strToU8('# Hi') })
    const zipAtt = await saveAttachment(dir, 'bundle.zip', zipBytes)
    assert.equal(zipAtt.kind, 'archive')
    const zipText = await extractDocument(dir, zipAtt.path)
    assert.match(zipText, /src\/index\.ts/)
    assert.match(zipText, /README\.md/)

    const binAtt = await saveAttachment(dir, 'firmware.bin', Buffer.from([0x00, 0xff, 0x10, 0x20]))
    assert.equal(binAtt.kind, 'binary')
    const binMeta = await extractDocument(dir, binAtt.path)
    assert.match(binMeta, /Бинарный файл|Метаданные файла/i)
    assert.match(binMeta, new RegExp(binAtt.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    const imgAtt = await saveAttachment(dir, 'shot.png', png1x1)
    assert.equal(imgAtt.kind, 'image')
    assert.equal(imgAtt.mime, 'image/png')
    const raw = await readUploadedFileBytes(dir, imgAtt.path)
    assert.equal(raw.kind, 'image')
    assert.equal(raw.bytes.equals(png1x1), true)

    assert.equal(await deleteUploadedFile(dir, binAtt.path), true)
    await assert.rejects(readUploadedFileBytes(dir, binAtt.path))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
```
Also add a test in `tests/chat-archive.test.cjs` archiving and restoring a session containing `.ts` and `.zip` `attachments[]` + `segments[]`.

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test tests/attachments-storage.test.cjs tests/chat-archive.test.cjs`
Expected: FAIL (`saveAttachment is not a function`).

- [ ] **Step 3: Implement `ImageUploads.ts`, `DocumentUploads.ts`, and `ChatArchive.ts` updates**

- In `src/main/services/ImageUploads.ts`:
  - Add `detectImageMime(bytes)` (magic bytes for PNG, JPEG, GIF, WebP, BMP `'BM'`, ICO `00 00 01 00`).
  - Add optional dynamic Electron `nativeImage` helper (loaded lazily inside `try { require('electron') } catch {}` so pure Node unit tests never crash):
    - `inspectImageDimensions(bytes)` returns `{ width, height }` if readable.
    - `normalizeImageForModel(bytes, extOrName, maxBytes = 20 * 1024 * 1024)` returns `{ mime, bytes, width, height }`:
      - If PNG/JPEG/GIF/WebP and `<= maxBytes`, return as-is!
      - If BMP/ICO or `> maxBytes`, decode via `nativeImage.createFromBuffer(bytes)`; if non-empty, resize/encode to PNG or JPEG (`toJPEG(88)` when large) to fit under `maxBytes`.
  - Add `readImageRaw(workspace, relativePath)` returning `{ bytes, mime }`.
- In `src/main/services/DocumentUploads.ts`:
  - Increase `MAX_BYTES` to `50 * 1024 * 1024`.
  - Sanitize extension (`safeExt = /^[a-z0-9]{1,16}$/i.test(rawExt) ? rawExt.toLowerCase() : ''`), validate `isSafeUploadRelativePath` via `UPLOAD_RELATIVE_PATH_PATTERN`.
  - Implement `saveAttachment` (handles 0-byte text files safely as empty text or 1+ byte files, detects `image` / `document` / `sqlite` / `archive` / `text` / `binary`, writes atomically via `flag: 'wx'` inside symlink-checked `.zipply/uploads/`, returns full `ChatAttachment`).
  - Implement `deleteUploadedFile`, `readUploadedFileBytes`, and expanded `extractDocumentBytes` (PDF + non-text PDF metadata fallback, DOCX, XLSX, IPYNB, SQLite via `inspectSqliteBytes`, ZIP listing via `fflate`, UTF-8 text/code/SVG, binary metadata).
  - Keep `saveDocument` & `readDocumentBytes` working cleanly.
- In `src/main/services/ChatArchive.ts`:
  - Update `imagePattern` & archive entry filter to accept `^\.zipply\/uploads\/[a-f0-9-]{36}(?:\.[a-z0-9]{1,16})?$` and `^(manifest\.json|images\/\d+\/[a-f0-9-]{36}(?:\.[a-z0-9]{1,16})?)$`.
  - Use `readUploadedFileBytes` / raw upload writing with `readImage` verification for PNG/JPG/WebP/GIF and `readDocumentBytes` for non-images.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test tests/attachments-storage.test.cjs tests/chat-archive.test.cjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/services/ImageUploads.ts src/main/services/DocumentUploads.ts src/main/services/ChatArchive.ts tests/attachments-storage.test.cjs tests/chat-archive.test.cjs
git commit -m "feat: support arbitrary file uploads, image normalization, and archive portability"
```

---

### Task 3: AI File & Image Reading (`AttachmentResolver`, `ReadFileTool`, `ContextCompactor`, `messageSanitizer`)

**Files:**
- Modify: `src/main/agent/core/AttachmentResolver.ts`
- Modify: `src/main/agent/tools/ReadFileTool.ts`
- Modify: `src/main/agent/core/ContextCompactor.ts`
- Modify: `src/main/agent/services/chat/messageSanitizer.ts`
- Test: `tests/attachments-read-tool.test.cjs`
- Test: `tests/fs-tools.test.cjs`

**Interfaces:**
- Consumes: `extractDocument`, `readUploadedFileBytes` from `DocumentUploads.ts`; `normalizeImageForModel`, `readImageRaw`, `readWorkspaceImage` from `ImageUploads.ts`; `inspectSqliteBytes` from `SqliteInspector.ts`
- Produces:
  - `AttachmentResolver.resolveMessages` resolves `zipply-document:`, `zipply-upload:`, `zipply-workspace:` cleanly for any file type and normalizes model images (including BMP/ICO and >4MB external/upload images) into `data:<mime>;base64,...`.
  - `ReadFileTool` reads images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`), documents (`.pdf`, `.docx`, `.xlsx`, `.ipynb`), `.sqlite`/`.db`/`.sqlite3` (table/column summary), `.zip` (archive entries), and all UTF-8 text/code files (including files inside `.zipply/uploads/`). External images up to 20 MB are normalized via `normalizeImageForModel` into <= 12 MB data buffers for `registerGeneratedImage`.

- [ ] **Step 1: Write failing test (`tests/attachments-read-tool.test.cjs`)**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { zipSync, strToU8 } = require('fflate')

function load(file) {
  const result = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('ReadFileTool reads zip archives, sqlite databases, and uploaded files in .zipply/uploads', async () => {
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const { createAttachmentResolutionMap, AttachmentResolver } = load('src/main/agent/core/AttachmentResolver.ts')
  const { saveAttachment } = load('src/main/services/DocumentUploads.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-read-att-'))
  try {
    const board = new Blackboard()
    const meta = createAttachmentResolutionMap()
    board.setArtifact('config', { workspacePath: dir, accessMode: 'automatic' })
    board.setArtifact('attachmentMeta', meta)
    const tool = new ReadFileTool()

    const zipBytes = zipSync({ 'hello.txt': strToU8('world') })
    await fs.writeFile(path.join(dir, 'pack.zip'), zipBytes)
    const zipRes = await tool.execute(JSON.stringify({ path: 'pack.zip' }), board)
    assert.equal(zipRes.success, true)
    assert.match(zipRes.formattedContent, /hello\.txt/)

    const uploaded = await saveAttachment(dir, 'notes.py', Buffer.from('print("ok")\n'))
    const uploadRead = await tool.execute(JSON.stringify({ path: uploaded.path }), board)
    assert.equal(uploadRead.success, true)
    assert.match(uploadRead.formattedContent, /print\("ok"\)/)

    const resolved = await AttachmentResolver.resolveMessages([
      { role: 'user', content: [{ type: 'text', text: `zipply-document:${uploaded.path}` }] }
    ], dir, meta)
    assert.match(resolved.texts.get(`zipply-document:${uploaded.path}`), /print\("ok"\)/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/attachments-read-tool.test.cjs`
Expected: FAIL (`pack.zip` fails as binary).

- [ ] **Step 3: Update `AttachmentResolver.ts`, `ReadFileTool.ts`, `ContextCompactor.ts`, `messageSanitizer.ts`**

- `AttachmentResolver.ts`: Raise `MAX_GENERATED_PNG_BYTES` to `12 * 1024 * 1024`, normalize images via `normalizeImageForModel` when reading `zipply-upload:` / `zipply-workspace:`, and resolve any file type through `extractDocument`.
- `ReadFileTool.ts`:
  - Add `.bmp`, `.ico` to `IMAGE_MIME_BY_EXT` (converting via `normalizeImageForModel` into PNG when external or non-web format).
  - Add `.zip` inspection (`unzipSync` entry summary, paginated cleanly).
  - Add `.sqlite`, `.db`, `.sqlite3`, `.s3db`, `.db3` (or `SQLite format 3\0` header check before `isBinaryFile`) using `inspectSqliteBytes` from `../../services/SqliteInspector`!
  - For external images up to 20 MB, pass normalized buffer to `AttachmentResolver.registerGeneratedImage`.
- `messageSanitizer.ts`: Ensure `resolveMessageAttachments` uses `AttachmentResolver.resolveMessages` / normalized image & document fallback cleanly.
- `ContextCompactor.ts`: Ensure `expandAttachmentsForSummary` and `_messageChars` handle arbitrary `zipply-document:` entries without throwing if a binary/image summary is cached.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test tests/attachments-read-tool.test.cjs tests/fs-tools.test.cjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/agent/core/AttachmentResolver.ts src/main/agent/tools/ReadFileTool.ts src/main/agent/core/ContextCompactor.ts src/main/agent/services/chat/messageSanitizer.ts tests/attachments-read-tool.test.cjs
git commit -m "feat: expand ReadFileTool and AttachmentResolver for images, archives, sqlite, and uploaded files"
```

---

### Task 4: Multimodal `steer`, Clipboard/Preview IPC & Preload Surface

**Files:**
- Modify: `src/main/ipc/WorkspaceIpcHandler.ts`
- Modify: `src/main/ipc/AgentIpcHandler.ts`
- Modify: `src/main/services/AgentRunService.ts`
- Modify: `src/main/agent/core/AgentRunner.ts`
- Modify: `src/preload/index.ts`
- Modify: `src/preload/index.d.ts`
- Test: `tests/attachments-ipc.test.cjs`

**Interfaces:**
- Consumes: `saveAttachment`, `deleteUploadedFile`, `readUploadedFileBytes` from `DocumentUploads.ts`; `AgentContentPart`, `AgentSteerPayload` from `src/shared/attachments.ts` / `agentEvents.ts`
- Produces in `WorkspaceIpcHandler.ts`:
  - `workspace:saveAttachment` (`{ folderPath, name, bytes }`) -> `{ attachment?: ChatAttachment; error?: string }`
  - `workspace:deleteAttachment` (`{ folderPath, relativePath }`) -> `{ deleted?: boolean; error?: string }`
  - `workspace:readAttachmentBytes` (`{ folderPath, relativePath }`) -> `{ bytes?: Uint8Array; mime?: string; error?: string }`
  - `workspace:openAttachment` (`{ folderPath, relativePath }`) -> `{ opened?: boolean; error?: string }`
  - `workspace:readClipboardFiles` -> `{ files?: Array<{ name: string; bytes: Uint8Array; mime?: string }>; error?: string }` (reads Electron `clipboard` `FileNameW` / `public.file-url` / `text/uri-list` and `clipboard.readImage()` safely within 50 MB limit)
- Produces in `AgentIpcHandler.ts` / `AgentRunService.ts` / `AgentRunner.ts`:
  - `agent:steer` accepts both legacy `{ requestId, sessionId, text }` and `{ requestId, sessionId, payload: { text, contentParts? } }` (also supporting `text` directly as payload string for backward compatibility).
  - `AgentRunner` `consumeSteers` & `drainSteers` accept `AgentSteerPayload`, pushing multimodal `{ role: 'user', content: contentParts }` when `contentParts?.length` is present, and recording textual summary in `taskState.userCorrections` + `steer_applied`.
  - `AgentRunService` derives `goal` and `summaryText` cleanly even when `latestUser.content` is a multimodal array (`content.filter(p => p.type === 'text')`).

- [ ] **Step 1: Write failing test (`tests/attachments-ipc.test.cjs`)**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file) {
  const result = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('AgentRunner drainSteers supports multimodal steer payloads with images and files', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const { saveAttachment } = load('src/main/services/DocumentUploads.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-steer-'))
  try {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const imgAtt = await saveAttachment(dir, 'ui.png', png)
    const sentBodies = []
    let turn = 0
    const transport = async (_url, init) => {
      const body = JSON.parse(init.body)
      sentBodies.push(body)
      turn++
      const text = turn === 1 ? '' : 'Got the image.'
      const toolCalls = turn === 1
        ? [{ id: 'tc1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }]
        : undefined
      return new Response(JSON.stringify({
        choices: [{ finish_reason: toolCalls ? 'tool_calls' : 'stop', message: { role: 'assistant', content: text, tool_calls: toolCalls } }]
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    let steered = false
    const events = []
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Start' }],
      {
        workspacePath: dir,
        model: 'gpt-4.1',
        apiKey: 'test',
        stream: false,
        accessMode: 'automatic',
        requestTransport: transport,
        consumeSteers: () => {
          if (steered) return []
          steered = true
          return [{
            text: 'Look at [ui.png]',
            contentParts: [
              { type: 'text', text: 'Look at [Вложение-фото: "ui.png" (#1)]' },
              { type: 'image_url', image_url: { url: `zipply-upload:${imgAtt.path}` } }
            ]
          }]
        }
      },
      evt => events.push(evt)
    )

    assert.equal(sentBodies.length >= 2, true)
    const secondReqMessages = sentBodies[1].messages
    const hasResolvedImg = secondReqMessages.some(m =>
      m.role === 'user' && Array.isArray(m.content) && m.content.some(p => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,'))
    )
    assert.equal(hasResolvedImg, true)
    assert.equal(events.some(e => e.type === 'steer_applied'), true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/attachments-ipc.test.cjs`
Expected: FAIL (`consumeSteers` currently filters only strings).

- [ ] **Step 3: Update `WorkspaceIpcHandler.ts`, `AgentIpcHandler.ts`, `AgentRunService.ts`, `AgentRunner.ts`, `preload/index.ts`, `preload/index.d.ts`**

- In `WorkspaceIpcHandler.ts`: add `workspace:saveAttachment`, `workspace:deleteAttachment`, `workspace:readAttachmentBytes`, `workspace:openAttachment` (`resolveInsideRoot` + `shell.openPath`), and `workspace:readClipboardFiles` (safely decoding `FileNameW` UTF-16LE buffer on win32 / `NSFilenamesPboardType` / `text/uri-list` + `clipboard.readImage().toPNG()`).
- In `AgentIpcHandler.ts` & `AgentRunService.ts` & `AgentRunner.ts`:
  - Support `AgentSteerPayload` (`string | { text: string; contentParts?: AgentContentPart[] }`) across IPC, `steerQueue`, journal (`serialize/deserialize` cleanly as text fallback if needed), and `drainSteers`.
  - Extract readable goal/summary text when `latestUser.content` is `AgentContentPart[]` (including empty text with attachments).
- In `preload/index.ts` & `preload/index.d.ts`: expose the new `workspace` methods and updated `agent.steer` signature.

- [ ] **Step 4: Run tests & typecheck**

Run: `node --test tests/attachments-ipc.test.cjs tests/agent-ipc-concurrency.test.cjs && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ipc/WorkspaceIpcHandler.ts src/main/ipc/AgentIpcHandler.ts src/main/services/AgentRunService.ts src/main/agent/core/AgentRunner.ts src/preload/index.ts src/preload/index.d.ts tests/attachments-ipc.test.cjs
git commit -m "feat: add attachment IPC, OS clipboard file reading, and multimodal steer support"
```

---

### Task 5: Photo Lightbox Viewer (`attachment-viewer.ts` + CSS)

**Files:**
- Create: `src/renderer/src/attachment-viewer.ts`
- Modify: `src/renderer/src/assets/chat.css`
- Test: `tests/attachment-viewer.test.cjs`

**Interfaces:**
- Produces in `src/renderer/src/attachment-viewer.ts`:
  - `LightboxItem`: `{ id?: string; name: string; src: string; metaText?: string; onReveal?: () => void }`
  - `openMediaLightbox(items: readonly LightboxItem[], initialIndex?: number): { close: () => void }`

- [ ] **Step 1: Write failing test (`tests/attachment-viewer.test.cjs`)**

Write pure zoom/pan clamp math unit test + Playwright DOM state test helper verifying `clampZoom` (`0.25..6`), `nextIndex` wrapping/bounds, and keyboard `Escape` / `ArrowRight` / `+` / `-` / `0` behavior (pure controller state exported as `createLightboxViewportController` for fast Node unit testing + DOM binding in `openMediaLightbox`).

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/attachment-viewer.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Implement `src/renderer/src/attachment-viewer.ts` and Lightbox styles in `src/renderer/src/assets/chat.css`**

- Fullscreen `<dialog class="media-lightbox">` or top-layer overlay in Zipply palette (`rgb(10 10 10 / 88%)` + `backdrop-filter: blur(12px)`, floating `#202020` / `0.4px`/`1px #303030` toolbar pill with `16px` radius).
- Zoom controls (`−`, zoom readout `%`, `+`, «Вписать» / `1:1`), wheel-zoom toward pointer, pointer drag pan when zoomed, double-click toggles fit vs `200%`, Prev/Next buttons when `items.length > 1`, optional reveal/folder action button, `Esc` / backdrop click close.
- Clean directional animation (`clip-path` / `opacity` disabled under `prefers-reduced-motion: reduce`).

- [ ] **Step 4: Run test & typecheck**

Run: `node --test tests/attachment-viewer.test.cjs && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/attachment-viewer.ts src/renderer/src/assets/chat.css tests/attachment-viewer.test.cjs
git commit -m "feat: add Zipply media lightbox viewer with zoom, pan, and gallery navigation"
```

---

### Task 6: Inline-Chip Composer Editor, Top Attachment Tray & Serialization (`composer-editor.ts` + CSS + HTML)

**Files:**
- Create: `src/renderer/src/composer-editor.ts`
- Modify: `src/renderer/index.html`
- Modify: `src/renderer/src/assets/composer.css`
- Modify: `src/renderer/src/assets/composer-actions.css`
- Test: `tests/composer-editor.test.cjs`

**Interfaces:**
- Consumes: `ChatAttachment`, `UserMessageSegment`, `AgentContentPart`, `summarizeAttachmentsForTitle` from `src/shared/attachments.ts`; `resolveTargetFileIcon` from `./file-icons`; `formatByteSize` from `src/shared/codeContext.ts`
- Produces in `src/renderer/src/composer-editor.ts`:
  - Pure serialization helpers (unit-testable in Node):
    - `buildContextualModelParts(segments: readonly UserMessageSegment[], attachments: readonly ChatAttachment[]): AgentContentPart[]` (places `[Вложение-фото: "<name>" (#k, путь: <path>)]` + `image_url: zipply-upload:<path>` and `[Вложение-файл: "<name>" (#k, путь: <path>)]` + `zipply-document:<path>` right at each inline chip's text position, deduplicating full document bodies on repeated mentions, and appends unreferenced top-tray attachments cleanly)
    - `segmentsToPlainText(segments: readonly UserMessageSegment[], attachments: readonly ChatAttachment[]): string`
    - `segmentsToPromptText(segments: readonly UserMessageSegment[], attachments: readonly ChatAttachment[]): string`
  - DOM controller `createComposerEditor({ inputEl, trayEl, onChange, onOpenImage })`:
    - Defines `.placeholder` and `.value` property getters/setters on `inputEl` so existing `.composer-input` callers/tests (`placeholder`, `getAttribute('placeholder')`, `.value`) continue working seamlessly.
    - Manages `attachments` map and incremental `.composer-file` cards in `trayEl` (exactly ONE `<button class="composer-file-remove">` inside each `.composer-file`; clicking card body inserts inline chip at saved/current caret; double-click or clicking corner preview badge on image opens Lightbox).
    - Inserts/removes `<span class="composer-inline-chip" contenteditable="false" data-attachment-id="...">` inside `inputEl` with thumbnail (`blob:` URL) or file-type icon + name + hover `×` button that removes ONLY that inline chip from the text.
    - Exposes `addAttachmentEntry(...)`, `removeAttachmentCompletely(id)`, `insertChipAtCaret(id)`, `hasContent()`, `hasUploading()`, `serialize()`, `restoreDraft(...)`, `clear()`, `getPlainText()`, `setPlainText(text)`.

- [ ] **Step 1: Write failing test (`tests/composer-editor.test.cjs`)**

Test `buildContextualModelParts` and `segmentsToPlainText`:
1. Inline image chip between two text phrases places `[Вложение-фото: ...]` + `image_url` strictly between those text parts.
2. Unreferenced top-tray attachments appear after the text with `[Вложение-...]` headers.
3. Repeated inline chip for the same document emits the full `zipply-document:` part once and uses a concise back-reference on repeat.
4. Empty text + attachments builds valid multimodal `modelParts` and summary title text.

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/composer-editor.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Implement `composer-editor.ts`, update `index.html`, `composer.css`, `composer-actions.css`**

- In `src/renderer/index.html`:
  - Inside `.composer-field`, add `<div class="composer-attachments zipply-scroll" aria-label="Прикреплённые файлы"></div>` before the `.composer-add` button.
  - Replace `<textarea class="composer-input zipply-scroll" rows="1" ...>` with `<div class="composer-input zipply-scroll" contenteditable="plaintext-only" role="textbox" aria-multiline="true" aria-label="Сообщение" placeholder="Напишите сообщение" data-empty="true"></div>`.
  - Remove `accept` restrictions if any on `#composer-file-input` (currently `<input id="composer-file-input" type="file" multiple hidden />`, keep it!).
- In `src/renderer/src/assets/composer.css`:
  - Update `.composer-field` grid so `.composer-attachments` spans `grid-column: 1 / -1` as top row, and controls sit cleanly on row 2 (`grid-template-columns: 36px minmax(0, 1fr) 36px 40px`).
  - Style `.composer-input[data-empty='true']::before { content: attr(placeholder); ... }`, `white-space: pre-wrap; word-break: break-word;`, `min-height: 40px; max-height: min(184px, max(64px, 35dvh));` so multiline height/scroll matches `<textarea>` cleanly.
  - Style `.composer-attachments`, `.composer-file` (photo thumbnail tile + file pill card), `.composer-file-remove` (hover-revealed cross with focus-visible accessibility), `.composer-inline-chip` (harmonious `--accent` tint `color-mix(in srgb, var(--accent) 26%, #242424)` + subtle accent outline + rounded `18×18px` photo thumbnail or `15×15px` file icon + name + hover `×` `.composer-inline-chip-remove`), and `.composer-drop-overlay` (for Drag & Drop).
- Implement `src/renderer/src/composer-editor.ts` cleanly.

- [ ] **Step 4: Run test & typecheck**

Run: `node --test tests/composer-editor.test.cjs && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/renderer/index.html src/renderer/src/composer-editor.ts src/renderer/src/assets/composer.css src/renderer/src/assets/composer-actions.css tests/composer-editor.test.cjs
git commit -m "feat: implement inline-chip composer editor, top attachment tray, and contextual serialization"
```

---

### Task 7: Composer Integration, Voice Adapter, Paste, Drag & Drop & `+` Menu

**Files:**
- Modify: `src/renderer/src/composer.ts`
- Modify: `src/renderer/src/composer-actions.ts`
- Modify: `src/renderer/src/composer-voice.ts`
- Test: `tests/composer-integration.test.cjs`

**Interfaces:**
- Consumes: `createComposerEditor`, `buildContextualModelParts` from `composer-editor.ts`; `openMediaLightbox` from `attachment-viewer.ts`; `window.api.workspace.saveAttachment`, `deleteAttachment`, `readClipboardFiles`
- Produces:
  - `composer.ts` coordinates uploads (ensuring chat workspace folder exists before saving via `ensureWorkspaceFolder`), paste (`Ctrl+V` files/images + OS clipboard fallback -> inserts into top tray AND inline chip at caret), Drag & Drop onto `.chat-workspace` / `.composer-field`, per-chat draft isolation across session switches, submission with empty text (when attachments exist), multimodal `steer` (`addToWork`), and `onRevertChat` restoring both text/segments and attachments.
  - `composer-actions.ts` dispatches selected files from `#composer-file-input` to `composer.ts` (via custom event `zipply:composer-add-files` or shared registry) and hides `#composer-actions` popover cleanly.
  - `composer-voice.ts` reads/writes text cleanly via editor adapter (`getValue`, `setValue`, `insertText`, `focus`) without clobbering existing attachments/chips when voice dictation starts or ends.

- [ ] **Step 1: Write failing test (`tests/composer-integration.test.cjs`)**

Test draft-switching isolation and voice adapter text insertion helper (preserving inline chips when voice appends/edits text).

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/composer-integration.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Update `composer-voice.ts`, `composer-actions.ts`, and `composer.ts`**

- Update `composer-voice.ts` to accept an `EditorAdapter` (`input` element + `getText` / `setText` / `focus`) instead of assuming `HTMLTextAreaElement`.
- Update `composer-actions.ts` so `#composer-file-input` forwards `FileList` to the registered composer attachment handler and closes `#composer-actions` (`actions.hidePopover?.()`).
- Update `composer.ts`:
  - Wire `createComposerEditor` on `.composer-input` + `.composer-attachments`.
  - Wire `paste` handler on `.composer-input` (and document when `.composer-input` focused):
    1. If `clipboardData.files.length > 0` -> upload & attach + insert inline chip at caret!
    2. Else if `clipboardData.getData('text/plain')` is empty -> call `window.api?.workspace?.readClipboardFiles?.()` to pick up Windows Explorer / Finder copied files or clipboard image -> upload & attach + insert inline chip at caret!
    3. Else let plain text paste proceed cleanly!
  - Wire Drag & Drop (`dragenter`, `dragover`, `dragleave`, `drop`) on `.chat-workspace` showing `.composer-drop-overlay` and adding dropped files to the top tray.
  - Sync `send.disabled` (`!hasContent && !stopMode`, plus wait or disable while uploading if needed).
  - Save/restore per-chat drafts on `onActiveChange` (never leaking unsent attachments across chats; clean up `.zipply/uploads/` via `deleteAttachment` when user clicks `×` on a top-tray card before sending).
  - Submit sends `{ text, segments, attachments, contentParts }` to `startLiveTurn` / `addToWork` / `addDemoTurn`.

- [ ] **Step 4: Run test & typecheck**

Run: `node --test tests/composer-integration.test.cjs && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/composer.ts src/renderer/src/composer-actions.ts src/renderer/src/composer-voice.ts tests/composer-integration.test.cjs
git commit -m "feat: integrate attachments, OS clipboard paste, drag-and-drop, and voice adapter in composer"
```

---

### Task 8: Messenger Feed Rendering, Persistence, Live/Demo Turns & Revert

**Files:**
- Modify: `src/renderer/src/chat-timeline.ts`
- Modify: `src/renderer/src/chat-live.ts`
- Modify: `src/renderer/src/chat-demo.ts`
- Modify: `src/renderer/src/chat-sessions.ts`
- Modify: `src/renderer/src/services/chatPersistence.ts`
- Modify: `src/renderer/src/message-actions.ts`
- Modify: `src/renderer/src/assets/chat.css`
- Test: `tests/chat-persistence-attachments.test.cjs`

**Interfaces:**
- Consumes: `ChatAttachment`, `UserMessageSegment`, `AgentContentPart` from `src/shared/attachments.ts`; `openMediaLightbox` from `attachment-viewer.ts`; `resolveTargetFileIcon` from `file-icons.ts`; `formatByteSize` from `src/shared/codeContext.ts`
- Produces:
  - `renderUserMessageEntry` / updated `bubble(text, role, options?)` in `chat-timeline.ts`:
    - Accepts optional `{ attachments?, segments?, folderPath?, previewUrls? }`.
    - Renders `.chat-user-message-stack` (or `.chat-message-user` + `.chat-user-media` grid + `.chat-user-files` cards), storing serialized `dataset.attachments` and `dataset.segments` + `dataset.rawText`.
    - Loads uploaded images via cached `blob:` URLs (`readAttachmentBytes` / `readImage` -> `URL.createObjectURL(new Blob(...))`) and opens `openMediaLightbox` on click (collecting all photos of the message or chat for gallery navigation!).
    - Clicking a file card opens it via `requestOpenWorkspaceFile` or `window.api.workspace.openAttachment`.
  - `chat-live.ts`: `startLiveTurn` & `addToWork` accept `attachments`, `segments`, `contentParts`, `previewUrls`; constructs `AgentHistoryMessage` with `contentParts` (or plain `text` when no attachments, preserving existing E2E history equality tests!).
  - `chat-demo.ts`: `addDemoTurn` & `addToWork` accept attachments/segments and mention attached file/photo names in demo reply.
  - `chat-sessions.ts`: `prepareActiveChatForMessage` accepts optional display/title summary so empty-text photo/file sends name the chat properly.
  - `chatPersistence.ts`: `serializeContainerToMessages` & `restoreMessagesToContainer` persist and restore `attachments` + `segments` cleanly (even when `content === ''`).
  - `message-actions.ts`: `copy` copies readable text + attachment names; `revert` passes `{ rawText, attachments, segments }` back to `composer.ts` (`onRevertChat`) so attachments and inline chips restore into the editor!

- [ ] **Step 1: Write failing test (`tests/chat-persistence-attachments.test.cjs`)**

Write DOM/serialization unit tests verifying `serializeContainerToMessages` & `restoreMessagesToContainer` round-trip user messages with `attachments[]`, `segments[]`, and empty `content: ''` (using a minimal DOM shim or Playwright in Task 9 + pure helper tests for attachment payload normalization).

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/chat-persistence-attachments.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Implement messenger bubble rendering, persistence, live/demo turns, and revert**

Update `chat-timeline.ts`, `chat.css`, `chat-live.ts`, `chat-demo.ts`, `chat-sessions.ts`, `chatPersistence.ts`, `message-actions.ts`, and `composer.ts` (`onRevertChat` callback).
Important detail: When a user message has **no** attachments and **no** segments (normal plain text message), render the exact `.chat-message.chat-message-user` DOM structure and push `{ role: 'user', content: text }` string so every existing test (e.g., `demo-renderer.test.cjs` line 1260 asserting `{ role: 'user', content: 'Проверь конфигурацию' }`) stays 100% intact!

- [ ] **Step 4: Run test & typecheck**

Run: `node --test tests/chat-persistence-attachments.test.cjs && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/chat-timeline.ts src/renderer/src/chat-live.ts src/renderer/src/chat-demo.ts src/renderer/src/chat-sessions.ts src/renderer/src/services/chatPersistence.ts src/renderer/src/message-actions.ts src/renderer/src/composer.ts src/renderer/src/assets/chat.css tests/chat-persistence-attachments.test.cjs
git commit -m "feat: add messenger media grids, file cards, persistence, and attachment revert"
```

---

### Task 9: E2E Browser & Electron Tests + `DESIGN.md` Update + Final Verification

**Files:**
- Modify: `tests/e2e/demo-renderer.test.cjs`
- Modify: `DESIGN.md`

- [ ] **Step 1: Add E2E tests in `tests/e2e/demo-renderer.test.cjs`**

Cover:
1. Attaching a PNG photo and a `.ts` code file via `#composer-file-input`, verifying top tray `.composer-attachments > .composer-file` cards appear.
2. Pasting an image (`ClipboardEvent` with PNG file) into `.composer-input`, verifying inline `.composer-inline-chip` appears inside `.composer-input` AND in `.composer-attachments`.
3. Hovering/clicking `.composer-inline-chip-remove` removes only the inline chip from `.composer-input` while preserving the file in `.composer-attachments`; clicking `.composer-file-remove` in the top tray removes both the card and any inline chips for that file.
4. Sending a message with photo + `.ts` file + inline chip renders `.chat-user-media img`, `.chat-user-files .chat-file-card`, and `.chat-inline-chip`; sending only a photo with empty text succeeds; sending attachments during an active turn routes multimodal `steer`.
5. Clicking a photo opens `.media-lightbox`; clicking zoom `+` / `−` / `100%` updates scale and `Escape` closes it.
6. Clicking Revert restores text, inline chips, and attachments back into `.composer-input` and `.composer-attachments`.

- [ ] **Step 2: Update `DESIGN.md`**

Document the new composer attachment strip, inline chip styling, messenger media grid & file cards, and Lightbox viewer in `DESIGN.md`.

- [ ] **Step 3: Run full verification suite**

Run:
- `npm run typecheck`
- `npm test`
- `npm run build`
- `npm run test:e2e`

Expected: ALL unit tests, typechecks, production build, and E2E tests PASS with zero errors.

- [ ] **Step 4: Commit**

```bash
git add tests/e2e/demo-renderer.test.cjs DESIGN.md
git commit -m "test: add E2E attachment/lightbox coverage and update DESIGN.md"
```
