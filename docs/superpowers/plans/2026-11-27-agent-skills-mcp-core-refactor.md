# Agent Skills, MCP, Subagents & Core Refactoring Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate duplicated logic, fix broken baseline tests, fix skill/MCP discovery and subagent inheritance bugs, preserve KV-cache stability, and decompose the monolithic `AgentRunner` / `ToolExecutor` core without breaking IPC or UI contracts.

**Architecture:**
1. Consolidate duplicated path-safety, text-sanitization, tool-classification, and skill-frontmatter parsing into two focused shared modules (`src/main/agent/core/ToolClassification.ts` and `src/main/agent/skills/skillValidation.ts`).
2. Fix MCP & Skill discovery: move `<available_skills>` and `<available_mcp>` into `SystemPromptPipeline` (`tier: 'session_static'`) so `messages[0]` stays KV-cacheable; fix `InstallSkillTool` marketplace cache lifetime across turns; upgrade `SaveSkillTool` to structured fields + in-memory validation; make `SearchExtensionToolsTool` handle `stdio` + `http` + plugin tools uniformly and fix `ManageMcpTool(connect)` + `AgentInteractionBroker` trust/approval bugs.
3. Fix `SpawnAgentTool` & `AgentRunner` subagent inheritance (`parentAgentTools` live sync, isolated `allowedExternalReadRoots` `Set`, `loaded_skills` propagation, strict subagent meta-tool policy) and decompose `AgentRunner.run` and `ToolExecutor.executeSequential` into single-purpose units.

**Tech Stack:** TypeScript, Node `node:test`, `esbuild`, Electron IPC, `yaml`, `@modelcontextprotocol/client`.

## Global Constraints

- Preserve all existing security boundaries: `McpTrustStore` v2 `fingerprint` binding, `McpConfigStore` `SecretStore` isolation, symlink/traversal checks in `SkillRepository` and `SkillImportService`, `requireMainFrame` and `plugins.list()` authority in `AgentIpcHandler`.
- Preserve existing uncommitted subagent feed work in `SpawnAgentTool.ts`, `SubagentManager.ts`, `AgentIpcHandler.ts`, `src/shared/subagents.ts`, and `src/renderer/`.
- Preserve `AgentRunner.run`, `runAgent`, `ToolExecutor.executeCalls`, `ToolExecutor.buildToolDefs`, `ExtensionRef`, and `ExtensionCatalog` public contracts.
- `npm run typecheck`, `npm test`, and `node --test src/renderer/src/components/chat-input/CommandPalette.test.cjs` must pass after completion.

---

## Phase 1: Fix Broken Baseline Tests & Critical Bugs

### Task 1: Fix Stale Baseline Tests (`mcp-trust-store`, `mcp-tool-adapter`, `skill-import-service`, `mcp-chat-connection`)

**Files:**
- Modify: `tests/mcp-trust-store.test.cjs:15-42`
- Modify: `tests/mcp-tool-adapter.test.cjs:26-28`
- Modify: `tests/skill-import-service.test.cjs:43-59, 125-143`
- Modify: `tests/mcp-chat-connection.test.cjs:27-134`

- [ ] **Step 1: Update `tests/mcp-trust-store.test.cjs` for v2 64-hex `fingerprint` API**

```js
// tests/mcp-trust-store.test.cjs
const FP_SEARCH = 'a'.repeat(64)
const FP_LIST = 'b'.repeat(64)
const FP_CHANGED = 'c'.repeat(64)

assert.equal(store.isTrusted('linear', 'mcp_linear_search_abc123', FP_SEARCH), false)
store.trust('linear', 'mcp_linear_search_abc123', 'search', FP_SEARCH)
store.trust('linear', 'mcp_linear_list_abc123', 'list', FP_LIST)
assert.equal(store.isTrusted('linear', 'mcp_linear_search_abc123', FP_SEARCH), true)
assert.equal(store.isTrusted('linear', 'mcp_linear_search_abc123', FP_CHANGED), false)
assert.equal(store.isTrusted('github', 'mcp_linear_search_abc123', FP_SEARCH), false)
```

- [ ] **Step 2: Update `tests/mcp-tool-adapter.test.cjs` to include `approvalPolicy: 'respect_access_mode'`**

```js
// tests/mcp-tool-adapter.test.cjs:26-28
assert.deepEqual(adapter.getApprovalRequest({ query: 'timeout' }), {
  kind: 'mcp',
  approvalPolicy: 'respect_access_mode',
  command: 'linear · search_issues',
  target: 'linear',
  serverId: 'linear',
  toolId: descriptor.id,
  toolName: 'search_issues',
  details: '{\n  "query": "timeout"\n}'
})
```

- [ ] **Step 3: Align `tests/skill-import-service.test.cjs` with full-bundle import and current size error message**

```js
// tests/skill-import-service.test.cjs:43-59
test('imports one valid skill folder from a nested zip and excludes sibling non-skill folders', async t => {
  const { directory, service } = await fixture(t)
  const archivePath = path.join(directory, 'skill.zip')
  const archive = zipSync({
    'bundle/frontend/SKILL.md': new TextEncoder().encode(body('Frontend skill')),
    'bundle/frontend/references/guide.md': new TextEncoder().encode('# Guide\n'),
    'bundle/agents/reviewer.md': new TextEncoder().encode('not a skill')
  })
  await fs.writeFile(archivePath, archive)
  const imported = await service.importFile(archivePath)
  assert.equal(imported.name, 'Frontend skill')
  const installedRoot = path.join(directory, 'skills')
  const folders = await fs.readdir(installedRoot)
  assert.equal(folders.length, 1)
  assert.deepEqual((await fs.readdir(path.join(installedRoot, folders[0]))).sort(), ['SKILL.md', 'references'])
})
// Line 142:
await assert.rejects(service.importFile(archivePath), /превышают допустимый размер|распаковать/i)
```

- [ ] **Step 4: Update `tests/mcp-chat-connection.test.cjs` to use `McpRegistryClient` + registered config instead of removed static `deepwiki`**

Provide a mock `McpRegistryClient` (`search`, `getCached`, `resolve`) to `McpConnectionService(config, mcp, registry)` and test:
1. `manage_mcp({ action: 'search', query: 'deepwiki' })` -> `manage_mcp({ action: 'install', serverName: 'ai.deepwiki/deepwiki' })` with `mcp_connection` approval, followed by `search_tools` auto-loading schema and calling the MCP tool with `mcp` approval.
2. Refusal / `read-only` / caller-supplied `url` rejection on `manage_mcp(connect)` for a configured server vs invalid server ID.
3. Aborting `connections.connectCatalog(serverName, endpoint, controller.signal)` discards registration and allows retry.

- [ ] **Step 5: Run the 4 repaired test files to verify green baseline**

Run: `node --test tests/mcp-trust-store.test.cjs tests/mcp-tool-adapter.test.cjs tests/skill-import-service.test.cjs tests/mcp-chat-connection.test.cjs`
Expected: PASS (0 failures).

---

### Task 2: Fix Critical Runtime Bugs in Skills, MCP Connection & Approval Broker

**Files:**
- Modify: `src/main/agent/index.ts:140-200`
- Modify: `src/main/agent/skills/InstallSkillTool.ts:39-149`
- Modify: `src/main/ipc/AgentInteractionBroker.ts:126-210`
- Modify: `src/main/agent/mcp/ManageMcpTool.ts:46-48, 89-91, 200-206`

- [ ] **Step 1: Write failing tests for multi-turn `install_skill` cache, `manage_mcp(connect)` immediate tool sync, and `AgentInteractionBroker` missing config resilience**

Add tests covering:
1. Two separate `runAgent()` turns: Turn 1 calls `install_skill(action="search")`, Turn 2 calls `install_skill(action="install", slug=...)` -> succeeds using shared `SkillMarketplaceClient` cache.
2. `manage_mcp(action="connect", serverId=...)` adds `serverId` to `selectedMcpToolServers` before `connect()`, so `onCatalogChanged -> syncServerTools` sees the server as selected.
3. `AgentInteractionBroker` `approval_request` when `mcpConfig.getDefinition()` throws -> returns safely (`false` / resolved without unhandled rejection) and computes `trustFingerprint` consistently with `McpToolAdapter`.
4. `manage_mcp(action="load")` is blocked in `read-only` / `planMode`.

- [ ] **Step 2: Run new tests to verify they fail**

Run: `node --test tests/codex-skills-harness.test.cjs tests/mcp-chat-connection.test.cjs tests/agent-ipc-concurrency.test.cjs`
Expected: FAIL on the new assertions.

- [ ] **Step 3: Fix `src/main/agent/index.ts`, `ManageMcpTool.ts`, and `AgentInteractionBroker.ts`**

1. In `src/main/agent/index.ts`:
   - Hoist a shared `defaultMarketplaceClient = new SkillMarketplaceClient()` at module scope (or accept `pluginRuntime?.skillMarketplace`) so `search` -> `install` cache survives across chat turns.
   - Declare `let searchSkillsTool: SearchSkillsTool | undefined` before `skillToolContext` to eliminate TDZ access.
   - In `ManageMcpTool` `connect` callback (`index.ts:190-197`), call `selectedMcpToolServers.add(serverId)` **before** `mcpConnections.connect(serverId, signal)` (and remove on error if not previously selected) so `onCatalogChanged -> syncServerTools` does not early-return.
2. In `src/main/agent/mcp/ManageMcpTool.ts`:
   - Add `canActivateMcpTools?: boolean` check (or inject via `actions` / `board.getArtifact('config')`) so `action="load"` refuses in `read-only` / `planMode`, matching `search_tools` and `SkillToolBindings`.
3. In `src/main/ipc/AgentInteractionBroker.ts`:
   - Extract `private resolveMcpServerIdentity(serverId: string, toolId: string)` that wraps both `mcpRuntime.getServerDefinition` / `mcpConfig.getDefinition` and `mcpRuntime.getServerInstanceId` in `try/catch`, preferring `mcpRuntime.getServerDefinition(serverId)` (same source as `McpToolAdapter`) with `mcpConfig?.getDefinition` fallback.

- [ ] **Step 4: Run tests to verify fixes pass**

Run: `node --test tests/codex-skills-harness.test.cjs tests/mcp-chat-connection.test.cjs tests/agent-ipc-concurrency.test.cjs`
Expected: PASS.

---

## Phase 2: Shared Utilities, Skills & MCP Architecture Cleanup

### Task 3: Extract Shared Path, Sanitization & Tool Classification Helpers

**Files:**
- Create: `src/main/agent/core/ToolClassification.ts`
- Create: `src/main/agent/skills/skillValidation.ts`
- Modify: `src/main/agent/core/ToolExecutor.ts:102-105, 237-255, 321-425, 566`
- Modify: `src/main/agent/core/ToolPathExtractor.ts:10-29, 81-104`
- Modify: `src/main/agent/core/AgentRunner.ts:47-48, 270-273, 442-443, 513-515, 631-678`
- Modify: `src/main/agent/skills/SkillRepository.ts`, `SaveSkillTool.ts`, `SkillImportService.ts`, `InstallSkillTool.ts`, `SkillMarketplaceClient.ts`, `SearchExtensionToolsTool.ts`
- Modify: `src/main/agent/mcp/ManageMcpTool.ts`

- [ ] **Step 1: Create `src/main/agent/core/ToolClassification.ts`**

Centralize:
- `isWithinDirectory(root: string, target: string): boolean`
- `sanitizeUntrustedText(value: string, maxLength: number): string`
- `FILE_READ_TOOLS` (`read_file`, `read_files`, `list_dir`, `search_project`, `find_files`, `code_intelligence`) — fixes missing `code_intelligence` in `ToolExecutor.executeSequential`!
- `WORKSPACE_EDIT_TOOLS` (`write_file`, `edit_file`, `apply_patch`)
- `SHELL_COMMAND_TOOLS` (`exec_command`, `write_stdin`, `terminal`, `run_command`, `process_start`, `process_poll`)
- `parseToolArguments(raw: string): Record<string, unknown>` & `extractPrimaryTargetPath(args: Record<string, unknown>): string`
- `ensureToolCallIds(toolCalls)` (replaces duplicated loops in `AgentRunner.ts`).

- [ ] **Step 2: Create `src/main/agent/skills/skillValidation.ts`**

Centralize:
- Unified limits (`MAX_SKILL_BYTES = 512 * 1024`, `MAX_SUPPORT_FILE_BYTES = 2 * 1024 * 1024`, `MAX_SUPPORT_FILES = 128`, `SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/`)
- `parseSkillFrontmatter(bytesOrMarkdown: Buffer | string, options?: { strictName?: boolean })` (used by `SkillRepository`, `SaveSkillTool`, `InstallSkillTool`, `SkillImportService`)
- `validateRelativeSkillPath(relativePath: string): string[]` (replaces 4 copies across `SkillRepository`, `SkillImportService`, `SkillMarketplaceClient`)
- `normalizeSkillSlugName(value: string): string` (replaces copies in `InstallSkillTool` and `SkillMarketplaceClient`).

- [ ] **Step 3: Refactor consumers to use `ToolClassification.ts` and `skillValidation.ts`**

Update all duplicated helpers in `ToolExecutor.ts`, `ToolPathExtractor.ts`, `AgentRunner.ts`, `SkillRepository.ts`, `SaveSkillTool.ts`, `SkillImportService.ts`, `InstallSkillTool.ts`, `SkillMarketplaceClient.ts`, `SearchExtensionToolsTool.ts`, and `ManageMcpTool.ts`.

- [ ] **Step 4: Run typecheck and existing unit tests**

Run: `npm run typecheck && npm test`
Expected: PASS.

---

### Task 4: Fix `SaveSkillTool`, `SearchSkillsTool`, `LoadSkillTool` & Move Skills + MCP Catalog into `SystemPromptPipeline`

**Files:**
- Modify: `src/main/agent/core/AgentBase.ts` (add `availableSkillsSummary?: string`, `availableMcpSummary?: string` to `AgentContext`)
- Modify: `src/main/agent/core/PromptProviders.ts` (add `SkillsProvider` & `McpCatalogProvider` with `tier: 'session_static'`)
- Modify: `src/main/agent/core/AgentRunner.ts:52-65, 170-180` (register `SkillsProvider` and `McpCatalogProvider`, pass context from `config`)
- Modify: `src/main/agent/skills/SkillRepository.ts` (parse optional `triggers`, `globs`, `tags`, `alwaysApply` in metadata without breaking standard `SKILL.md`)
- Modify: `src/main/agent/skills/SaveSkillTool.ts` (structured params `name`, `description`, `instructions`, `triggers?`, `globs?`, `tags?` + backward-compatible `markdown`; **in-memory** validation via `parseSkillFrontmatter` with zero temp files on disk)
- Modify: `src/main/agent/skills/SearchSkillsTool.ts` (score `name`, `description`, `triggers`, `globs`, `tags`, `toolRefs`; add `getDisplayInfo()`)
- Modify: `src/main/agent/skills/LoadSkillTool.ts` (record `loaded_skills` on `Blackboard`; clone `allowedExternalReadRoots` `Set` safely instead of mutating shared parent reference)
- Modify: `src/main/agent/index.ts:34-58, 168-179` (pass `availableSkillsSummary` & `availableMcpSummary` instead of dumping `<available_skills>` with raw `[dir: ...]` into `extensionRuntimeContext`)
- Modify: `tests/codex-skills-harness.test.cjs` (verify `<available_skills>` is in `messages[0]` and byte-identical across turns; test structured `save_skill` & `loaded_skills` tracking)

- [ ] **Step 1: Write tests for `SkillsProvider` in `messages[0]`, `McpCatalogProvider`, structured `save_skill`, and `SearchSkillsTool` trigger/glob ranking**

- [ ] **Step 2: Run new tests to verify they fail**

Run: `node --test tests/codex-skills-harness.test.cjs tests/prompt-caching-and-harness.test.cjs`
Expected: FAIL on new assertions.

- [ ] **Step 3: Implement `SkillsProvider`, `McpCatalogProvider`, in-memory `SaveSkillTool`, enhanced `SearchSkillsTool`, and `LoadSkillTool` `loaded_skills` tracking**

- [ ] **Step 4: Run tests + typecheck**

Run: `npm run typecheck && node --test tests/codex-skills-harness.test.cjs tests/prompt-caching-and-harness.test.cjs tests/skills-repository.test.cjs`
Expected: PASS.

---

### Task 5: Unify `SearchExtensionToolsTool` & Fix `stdio` / `http` / Plugin Discovery

**Files:**
- Modify: `src/main/agent/mcp/McpConnectionService.ts:115-155`
- Modify: `src/main/agent/skills/SearchExtensionToolsTool.ts:20-133`
- Modify: `src/main/agent/skills/SkillToolBindings.ts:22-127`
- Modify: `src/main/agent/index.ts:105-245`
- Modify: `src/main/agent/tools/ToolBase.ts` & `src/main/agent/core/ToolExecutor.ts:148-150`

- [ ] **Step 1: Write failing tests for:**
  1. Already-connected `stdio` MCP server tools being discoverable and auto-loaded by `search_tools` (and disconnected `stdio` servers appearing in `notAttempted`).
  2. `search_tools` auto-loading matched **plugin** tools (just like MCP tools) so a plugin tool works in 1 hop without a separate `plugin_manager(load)` call.
  3. `read-only` / `planMode` omitting `manage_mcp` and `install_skill` from `toolDefs` via `ToolBase.isAvailableInReadOnly()` (while preserving `spawn_agent`).
  4. `runAgent` omitting `plugin_manager` schema when `installedPlugins` is empty (while preserving `createAgentSnapshot` direct-call unit test behavior in `cybersec-plugin.test.cjs`).

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test tests/mcp-chat-connection.test.cjs tests/plugin-lazy-loading.test.cjs tests/cybersec-plugin.test.cjs`
Expected: FAIL on new assertions.

- [ ] **Step 3: Implement unified capability discovery & read-only schema filtering**

1. In `McpConnectionService.connectConfigured`: include already-connected `stdio` and `http` servers in `connected`, only auto-connect matching `http` servers, and report all unstarted `http` + `stdio` servers in `notAttempted`.
2. In `SearchExtensionToolsTool`:
   - Include tools from all `connected` MCP servers (even if not yet in `selectedMcpServers`) and add `serverId` to `selectedMcpServers` when auto-loading up to 3 matches.
   - Also auto-load matched `plugin` tools via `PluginManagerTool.loadTool` (when `canActivateMcpTools !== false` / writable or read-only plugin tool), and add `getDisplayInfo()`.
3. In `ToolBase.ts` / `ToolExecutor.buildToolDefs`: add optional `isAvailableInMode?(readOnly: boolean): boolean` so `ManageMcpTool` and `InstallSkillTool` are excluded from `toolDefs` when `readOnly` is true.
4. In `src/main/agent/index.ts`: pass `omitManagerWhenEmpty: true` (or only register `plugin_manager` in `createAgentSnapshot` when `ids.length > 0 || options.keepManagerWhenEmpty !== false`) so empty-plugin runs save 216 schema tokens.

- [ ] **Step 4: Run tests + typecheck**

Run: `npm run typecheck && node --test tests/mcp-chat-connection.test.cjs tests/plugin-lazy-loading.test.cjs tests/cybersec-plugin.test.cjs`
Expected: PASS.

---

## Phase 3: Subagent Inheritance, KV-Cache Stability & Core Decomposition

### Task 6: Fix `SpawnAgentTool` Inheritance, Isolation & `parentAgentTools` Live Sync

**Files:**
- Modify: `src/main/agent/core/AgentRunner.ts:120, 125-128, 251-258`
- Modify: `src/main/agent/tools/SpawnAgentTool.ts:165-256, 408-434`
- Modify: `src/main/agent/core/PromptProviders.ts:204-215` (render inherited `loadedSkills` cleanly for subagents)
- Create/Update: `tests/agent-subagent-lifecycle.test.cjs`

- [ ] **Step 1: Write failing tests for subagent inheritance & isolation:**
  1. Parent loads a plugin/MCP tool mid-run (`load_skill` or `search_tools`), then spawns `worker` -> `worker` inherits the dynamically loaded tool (`parentAgentTools` updated on `Blackboard` whenever `refreshToolDefs` updates).
  2. Parent loads a skill via `load_skill` mid-run -> spawned subagent inherits the loaded skill instructions (`loaded_skills` on `Blackboard`) AND `allowedExternalReadRoots` snapshot without mutating parent's `Set` if child loads another skill.
  3. `explorer` / `reviewer` read-only subagents do **not** receive `install_skill`, `save_skill`, `search_skills`, `load_skill`, `search_tools`, `plugin_manager`, `manage_mcp`, and do **not** receive parent's `install_skill`/`save_skill` instructions in `extensionRuntimeContext`.
  4. `worker` subagents do **not** receive parent-mutating `search_tools` / `load_skill` / `install_skill` / `save_skill` closures (or get isolated child-scoped skill tools, never mutating parent `AgentBase`).

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/agent-subagent-lifecycle.test.cjs`
Expected: FAIL on new assertions.

- [ ] **Step 3: Implement clean subagent isolation & inheritance in `AgentRunner.ts`, `SpawnAgentTool.ts`, and `PromptProviders.ts`**

- Inside `AgentRunner.refreshToolDefs()`: update `blackboard.setArtifact('parentAgentTools', agent.getTools(), false)` whenever `cachedToolSignature` changes.
- In `AgentRunner.run()`: clone `allowedExternalReadRoots` into a fresh `Set` on child `Blackboard` unconditionally (even when initially empty!) so `LoadSkillTool` in a child never mutates parent's `Set`.
- In `SpawnAgentTool.ts`:
  - Read live `board.getArtifact('allowedExternalReadRoots')` and `board.getArtifact('loaded_skills')` into `childConfig` / `childBoard`.
  - Strip `['ask_user', 'update_plan', 'plugin_manager', 'manage_mcp', 'install_skill', 'save_skill', 'search_skills', 'load_skill', 'search_tools']` from `createChildAgent` so subagents never mutate parent closures or global user skill libraries; pass active `loaded_skills` via `RoleInstructionsProvider` / child context.
  - Omit parent's `extensionRuntimeContext` from `childConfig` (keep only `allowedExternalReadRoots` and explicit `loaded_skills`).

- [ ] **Step 4: Run tests**

Run: `npm run typecheck && node --test tests/agent-subagent-lifecycle.test.cjs tests/subagent-manager.test.cjs`
Expected: PASS.

---

### Task 7: Decompose `AgentRunner.run` and `ToolExecutor.executeSequential` & Stabilize KV-Cache

**Files:**
- Create: `src/main/agent/core/LoopWatchdog.ts` (oscillation, no-progress, passive-poll, repeated-failure, and process/terminal verification tracking)
- Create: `src/main/agent/core/HistoryJournalHelper.ts` (`toSavedHistory`, `historySinceStart`, `checkpoint`, `isInternalContextMessage`)
- Modify: `src/main/agent/core/AgentRunner.ts` (slim orchestration calling `LoopWatchdog` & `HistoryJournalHelper`; place `zipply_runtime_context` / volatile `taskState` updates without busting Turn 1 prefix across turns)
- Modify: `src/main/agent/core/ToolExecutor.ts` (split 384-line `executeSequential` into `authorizeToolCall`, `executeToolWithRetry`, `finalizeToolResult`)
- Modify: `src/main/agent/agents/ZipplyAgent.ts`, `BuiltInPlugins.ts`, `SpawnAgentTool.ts` (remove dead prompt string builders or delegate to `SystemPromptPipeline`)

- [ ] **Step 1: Add unit tests for `LoopWatchdog`, `HistoryJournalHelper`, and multi-turn KV-cache prefix stability**

Verify across Turn 1 -> Turn 2 (`AgentRunner.run` called twice with accumulated history) that `messages[0]` and earlier user/assistant messages remain stable before the newly appended turn's `runtime_context`.

- [ ] **Step 2: Extract `LoopWatchdog.ts` and `HistoryJournalHelper.ts` from `AgentRunner.ts`**

Keep `AgentRunner.run` focused on round orchestration (~250–300 lines max).

- [ ] **Step 3: Decompose `ToolExecutor.executeSequential` into focused helpers**

Extract `authorizeToolCall` (planMode/read-only, validate, path checks, command policy, approval), `executeToolWithRetry` (EPERM/EROFS/EACCES retry), and `finalizeToolResult` (truncation, spill-log external read whitelist, formatting).

- [ ] **Step 4: Run full harness & caching tests**

Run: `npm run typecheck && node --test tests/prompt-caching-and-harness.test.cjs tests/tool-harness-optimization.test.cjs tests/agent-efficiency.test.cjs tests/agent-headless.test.cjs tests/agent-quality-eval.test.cjs`
Expected: PASS.

---

### Task 8: Sync Presentation Labels, Docs & Full Verification

**Files:**
- Modify: `src/shared/toolPresentation.ts:145-185` (add `manage_mcp`, `search_tools`, `load_skill`, `search_skills`, `install_skill`, `save_skill`, `plugin_manager`)
- Modify: `src/shared/activity.ts:59-64` (hide hashed `skill:...` IDs in `load_skill`, add `manage_mcp`)
- Modify: `src/renderer/src/components/tools/ToolHeader.tsx:172-188` (add `manage_mcp` to `knownLabels`)
- Modify: `src/renderer/src/components/tools/ToolResultView.tsx:188` (add `manage_mcp` and `search_tools`)
- Modify: `docs/agent-skills.md` & `docs/superpowers/specs/2026-11-26-agent-harness-comparison.md` (remove stale `propose_skill`/`SkillProposalStore` references and update `save_skill`/`search_tools` behavior)

- [ ] **Step 1: Update `toolPresentation.ts`, `activity.ts`, `ToolHeader.tsx`, `ToolResultView.tsx`, and docs**

- [ ] **Step 2: Run full verification suite**

Run:
`npm run typecheck && npm test && node --test src/renderer/src/components/chat-input/CommandPalette.test.cjs && npm run agent:eval`
Expected: PASS across typecheck, all unit tests, CommandPalette tests, and headless eval fixtures.
