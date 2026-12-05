# Project Creation & Enhanced Vectorization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add dual-mode project creation (choose folder or create by name + optional path) and upgrade code context vectorization to default to `api`, stream progress/GB size estimates for existing projects, persist batches incrementally, and include vector index storage in Data Settings.

**Architecture:** Shared types and byte formatting live in `src/shared/codeContext.ts`. Main-process project creation lives in `PlatformPaths.ts` and `WorkspaceIpcHandler.ts`, while incremental vectorization, size estimation, model-change invalidation, pause/cancel/resume, and storage accounting live in `WorkspaceContextDb.ts`, `EmbeddingProvider.ts`, `CodeContextService.ts`, and `CodeContextIpcHandler.ts`. Renderer consumes updates via `preload` and a centralized `codeContextStore.ts` driving sidebar indicators, top progress banner, composer context card, project creator popover, and Data Settings.

**Tech Stack:** TypeScript, Electron IPC, `sql.js`, Node `node:test`, `esbuild`, Playwright (`playwright-core`)

**Spec:** `docs/superpowers/specs/2026-12-04-project-creation-and-vectorization-design.md`

## Global Constraints
- Follow `DESIGN.md`: dark surfaces `#101010`/`#171717`/`#202020`/`#242424`, subtle `#303030`/`#2c2c2c` borders, no `text-transform: uppercase` on `.settings-card-title`, `clip-path: inset(...)` + directional offset animations for popovers/banners.
- Preserve existing element IDs (`#settings-storage-size`, `#settings-panel-data`, `#chat-status-pill`, `#composer-context`, etc.) and keep existing tests passing.
- Default `embeddingMode` is `'api'` (do not silently fall back to main chat model when `embeddingModel` is empty).
- Support `Б`, `КБ`, `МБ`, `ГБ` byte formatting consistently across main/renderer.
- Never delete named project directories from disk on session/project removal.

---

### Task 1: Shared Code Context Contracts & Byte Formatting

**Files:**
- Modify: `src/shared/codeContext.ts`
- Modify: `src/renderer/src/services/workspaceContext.ts`
- Modify: `src/renderer/src/services/settingsService.ts`
- Test: `tests/code-context-contracts.test.cjs`

**Interfaces:**
- Produces in `src/shared/codeContext.ts`:
  - `VectorizationState`, updated `CodeContextIndexStatus`, `WorkspaceVectorStorageItem`, `CodeContextStorageStats`
  - `DEFAULT_CODE_CONTEXT_SETTINGS.embeddingMode === 'api'`
  - `formatByteSize(bytes: number): string`

- [ ] **Step 1: Write failing test (`tests/code-context-contracts.test.cjs`)**
  - Verify `DEFAULT_CODE_CONTEXT_SETTINGS.embeddingMode === 'api'` and `formatByteSize` formats B, KB, MB, GB (e.g., `1.5 ГБ` for `1.5 * 1024**3`).
- [ ] **Step 2: Run test to verify failure**
  - `node --test tests/code-context-contracts.test.cjs`
- [ ] **Step 3: Implement shared contracts & `formatByteSize` in `src/shared/codeContext.ts`**
  - Update `workspaceContext.ts` and `settingsService.ts` to re-export/use `formatByteSize` from `src/shared/codeContext.ts`.
- [ ] **Step 4: Run test & typecheck**
  - `node --test tests/code-context-contracts.test.cjs` and `npm run typecheck`.

---

### Task 2: Project Path Resolution & `workspace:createProject` IPC

**Files:**
- Modify: `src/main/services/PlatformPaths.ts`
- Modify: `src/main/ipc/WorkspaceIpcHandler.ts`
- Test: `tests/chat-workspace-folder.test.cjs`

**Interfaces:**
- Produces in `src/main/services/PlatformPaths.ts`:
  - `getDefaultProjectsDir(platform?: NodeJS.Platform, homeDir?: string): string`
  - `sanitizeProjectFolderName(name: string): string`
  - `resolveNewProjectDir(projectName: string, parentPath?: string, platform?: NodeJS.Platform, homeDir?: string): Promise<{ folderPath: string; name: string }>`
- Produces in `WorkspaceIpcHandler`:
  - Sync IPC `'workspace:defaultProjectsDir'`
  - Async IPC `'workspace:createProject'` accepting `{ name: string; parentPath?: string }` returning `{ success: boolean; folderPath?: string; name?: string; error?: string }`

- [ ] **Step 1: Add failing tests to `tests/chat-workspace-folder.test.cjs`**
  - Test `sanitizeProjectFolderName`, `getDefaultProjectsDir`, `resolveNewProjectDir` (with default dir, deduplication when folder exists, and custom `parentPath`), and `workspace:createProject` IPC creating directory without deleting on `deleteSession`.
- [ ] **Step 2: Run test to verify failure**
  - `node --test tests/chat-workspace-folder.test.cjs`
- [ ] **Step 3: Implement `PlatformPaths.ts` helpers and `WorkspaceIpcHandler.ts` handlers**
- [ ] **Step 4: Run test to verify pass**
  - `node --test tests/chat-workspace-folder.test.cjs`

---

### Task 3: `WorkspaceContextDb` Batch Embeddings, Metadata & File Inspection

**Files:**
- Modify: `src/main/services/context/WorkspaceContextDb.ts`
- Test: `tests/code-context-db.test.cjs`

**Interfaces:**
- Produces in `WorkspaceContextDb`:
  - `getPendingEmbeddingChunks(): StoredChunkRow[]`
  - `getEmbeddingCounts(): { totalChunks: number; embeddedChunks: number }`
  - `updateChunkEmbeddingsBatch(items: ReadonlyArray<{ id: string; embedding: Float32Array }>): void`
  - `clearAllEmbeddings(): void`
  - `getDbFileSizeBytes(): Promise<number>`
  - `inspectWorkspaceContextDb(dbFilePath: string): Promise<WorkspaceVectorStorageItem | null>`

- [ ] **Step 1: Write failing test (`tests/code-context-db.test.cjs`)**
  - Create DB with chunks (`embedding = null`), verify `getPendingEmbeddingChunks()`, batch update `updateChunkEmbeddingsBatch()`, `clearAllEmbeddings()`, `getDbFileSizeBytes()`, and `inspectWorkspaceContextDb()` reading `workspace_path` meta and counts on a closed DB file.
- [ ] **Step 2: Run test to verify failure**
  - `node --test tests/code-context-db.test.cjs`
- [ ] **Step 3: Implement methods in `WorkspaceContextDb.ts`**
- [ ] **Step 4: Run test to verify pass**
  - `node --test tests/code-context-db.test.cjs`

---

### Task 4: `EmbeddingProvider` Batch Progress, Model Info & Strict API Diagnostics

**Files:**
- Modify: `src/main/services/context/EmbeddingProvider.ts`
- Modify: `src/main/agent/services/ChatService.ts`
- Test: `tests/embedding-provider.test.cjs`

**Interfaces:**
- Produces in `EmbeddingProvider`:
  - `isAvailable(mode: EmbeddingMode): boolean` (requires `config.embeddingModel?.trim()`)
  - `getUnavailableReason(mode: EmbeddingMode): string | null`
  - `getModelInfo(): { model: string; estimatedDimension: number }`
  - `embedWithProgress(texts: string[], mode: EmbeddingMode, options?: { signal?: AbortSignal; batchSize?: number; onBatch?: (startIndex: number, vectors: Float32Array[]) => void | Promise<void> }): Promise<{ completedCount: number; dimension: number; error?: string; aborted?: boolean }>`

- [ ] **Step 1: Write failing test (`tests/embedding-provider.test.cjs`)**
  - Verify `isAvailable('api')` returns `false` when `embeddingModel` is empty even if `model` is set; verify `getUnavailableReason`; verify `embedWithProgress` invokes `onBatch` per batch and preserves partial completion count + returns error/aborted reason when a later batch fails or aborts.
- [ ] **Step 2: Run test to verify failure**
  - `node --test tests/embedding-provider.test.cjs`
- [ ] **Step 3: Implement `EmbeddingProvider.ts` and remove chat-model fallback in `ChatService.embed`**
- [ ] **Step 4: Run tests (`tests/embedding-provider.test.cjs`, `tests/openrouter-settings.test.cjs`)**

---

### Task 5: `CodeContextService` Incremental Vectorization, Guards, Pause/Resume & Storage Stats + IPC

**Files:**
- Modify: `src/main/services/context/CodeContextService.ts`
- Modify: `src/main/ipc/CodeContextIpcHandler.ts`
- Modify: `src/main/services/AgentRunService.ts`
- Test: `tests/code-context-vectorization.test.cjs`

**Interfaces:**
- Produces in `CodeContextService`:
  - `activateWorkspace(workspacePath: string): Promise<CodeContextIndexStatus>`
  - `startVectorization(workspacePath: string): Promise<CodeContextIndexStatus>`
  - `pauseVectorization(workspacePath: string): Promise<CodeContextIndexStatus>`
  - `cancelVectorization(workspacePath: string): Promise<CodeContextIndexStatus>`
  - `skipVectorization(workspacePath: string): Promise<CodeContextIndexStatus>`
  - `getStorageStats(): Promise<CodeContextStorageStats>`
  - Incremental batch progress via `onStatusChanged`, `dbSizeBytes` & `estimatedTotalBytes`, backfill of unembedded chunks, model-change invalidation via `meta.embedding_model`, large-project threshold (`autoVectorizeMaxChunks`, `autoVectorizeMaxBytes`).
- Produces in `CodeContextIpcHandler`:
  - IPC handlers `codeContext:activateWorkspace`, `codeContext:startVectorization`, `codeContext:pauseVectorization`, `codeContext:cancelVectorization`, `codeContext:skipVectorization`, `codeContext:getStorageStats`.
- Fixes in `AgentRunService.ts`:
  - Attach code context tools whenever `this.codeContext?.getSettings().enabled` is true.

- [ ] **Step 1: Write failing tests (`tests/code-context-vectorization.test.cjs`)**
  - Test 1: Incremental batch progress events (`vectorState: 'vectorizing'`) + pause/resume preserves already-embedded batches.
  - Test 2: Backfill existing BM25-only project when embedder becomes available (`activateWorkspace` vectorizes `embedding IS NULL` chunks).
  - Test 3: Large existing project (`> autoVectorizeMaxChunks`) stops at `awaiting_confirmation` with `estimatedTotalBytes`, and proceeds on `startVectorization` or stays `bm25_only` on `skipVectorization`.
  - Test 4: Embedding model change invalidates old embeddings and re-vectorizes.
  - Test 5: API failure in `'api'` mode surfaces `vectorState: 'error'` and `lastError`.
  - Test 6: `getStorageStats()` counts `.db` files on disk with `workspacePath` and `sizeBytes`.
- [ ] **Step 2: Run test to verify failure**
  - `node --test tests/code-context-vectorization.test.cjs`
- [ ] **Step 3: Implement `CodeContextService.ts`, `CodeContextIpcHandler.ts`, and `AgentRunService.ts`**
- [ ] **Step 4: Run all context tests (`tests/code-context*.test.cjs`)**

---

### Task 6: Preload Bridge & Renderer `codeContextStore.ts`

**Files:**
- Modify: `src/preload/index.ts`
- Modify: `src/preload/index.d.ts`
- Create: `src/renderer/src/services/codeContextStore.ts`
- Test: `tests/code-context-store.test.cjs`

**Interfaces:**
- Produces in `window.api.workspace`:
  - `defaultProjectsDir: string`
  - `createProject: (name: string, parentPath?: string) => Promise<{ success: boolean; folderPath?: string; name?: string; error?: string }>`
- Produces in `window.api.codeContext`:
  - `activateWorkspace`, `startVectorization`, `pauseVectorization`, `cancelVectorization`, `skipVectorization`, `getStorageStats`
- Produces in `src/renderer/src/services/codeContextStore.ts`:
  - `getWorkspaceVectorStatus`, `activateWorkspaceVectorization`, `startWorkspaceVectorization`, `pauseWorkspaceVectorization`, `cancelWorkspaceVectorization`, `skipWorkspaceVectorization`, `subscribeCodeContextStatus`, `initCodeContextStore`

- [ ] **Step 1: Write failing test (`tests/code-context-store.test.cjs`)**
  - Test store status tracking, workspace activation deduplication, and `onStatusChanged` updates.
- [ ] **Step 2: Run test to verify failure**
  - `node --test tests/code-context-store.test.cjs`
- [ ] **Step 3: Update `preload/index.ts`, `preload/index.d.ts`, and create `codeContextStore.ts`**
- [ ] **Step 4: Run test & `npm run typecheck`**

---

### Task 7: Renderer UI — Project Creator, Vectorization Indicators & Banner, Composer & Data Settings

**Files:**
- Modify: `src/renderer/index.html`
- Modify: `src/renderer/src/projects.ts`
- Create: `src/renderer/src/vectorizationBanner.ts`
- Modify: `src/renderer/src/composer.ts`
- Modify: `src/renderer/src/chatStatusPill.ts`
- Modify: `src/renderer/src/settings-dialog.ts`
- Modify: `src/renderer/src/assets/sidebar.css`
- Modify: `src/renderer/src/assets/window.css`
- Modify: `src/renderer/src/assets/settings-dialog.css`
- Modify: `tests/e2e/demo-renderer.test.cjs`

- [ ] **Step 1: Update `src/renderer/index.html`**
  - Add `#sidebar-project-creator` card below `.sidebar-new-project` (name input, optional path input + browse button, path preview, Create/Cancel, "Выбрать существующую папку…").
  - Add `#vectorization-banner` in `.chat-workspace` below `.window-header`.
  - Add vectorization status line in `#chat-status-details` and `#composer-context-details`.
  - Default `embeddingMode` radio in `#settings-code-context-embedding` to `api`.
  - Update `#settings-panel-data` («Локальное хранилище») to show total storage (`#settings-storage-size`), settings breakdown (`#settings-app-storage-size`), vector index breakdown (`#settings-vector-storage-size`, `#settings-vector-storage-desc`, `#settings-vector-clear`).
- [ ] **Step 2: Update CSS (`sidebar.css`, `window.css`, `settings-dialog.css`)**
  - Style `#sidebar-project-creator` with `clip-path` + offset transition, project row `.sidebar-project-vector-badge`, and `#vectorization-banner` matching `DESIGN.md` palette/radii.
- [ ] **Step 3: Implement `projects.ts`, `vectorizationBanner.ts`, `chatStatusPill.ts`, `composer.ts`, and `settings-dialog.ts`**
  - Wire `initCodeContextStore()` and `initVectorizationBanner()` from `composer.ts`.
  - Wire project creation card (create by name + optional path, or pick folder) and project selection activation + sidebar status badge.
  - Wire `settings-dialog.ts` Data tab storage calculation (`appStorage` + `codeContext.getStorageStats()`) and clearing, plus re-activating active workspace after router save.
- [ ] **Step 4: Update & expand `tests/e2e/demo-renderer.test.cjs`**
  - Update project creation test to cover both new project creation (name + optional path) and folder path selection, plus add tests for vectorization banner/progress states and Data Settings storage accounting.

---

### Task 8: Full Verification

- [ ] **Step 1: Run TypeScript checks**
  - `npm run typecheck`
- [ ] **Step 2: Run full unit test suite**
  - `npm test`
- [ ] **Step 3: Run build & E2E tests**
  - `npm run build`
  - `npm run test:e2e`
