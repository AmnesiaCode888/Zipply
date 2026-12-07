# Prompt & Token Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce Zipply's baseline prompt and tool-schema token footprint by ~60–75%, eliminate per-turn KV/prompt cache invalidation bugs across providers, and consolidate context/memory tools into compact action-routed interfaces.

**Architecture:** Rewrite system prompt sections (`PromptProviders.ts`) in ultra-dense English (with `"Reply in the user's language"`), isolate a lean ~640-char subagent prompt, move session-static sandbox/mode/date metadata into `EnvironmentProvider` (`session_static`), keep `messages[0]` immutable by moving `visualPrompt` to the dynamic tail, avoid prepending volatile `runtime_context`/`taskStateBlock` on trivial single-turn runs, fix `prompt_cache_key`/`cache_control`/`session_id` routing in `completionsProtocol.ts`, merge 5 context/memory tools into `context_search` and `project_memory`, and tighten all remaining tool schemas.

**Tech Stack:** TypeScript 5.9, Node `node:test`, `esbuild`, Electron main/renderer services.

**Spec:** `prompt_optimization_audit.md` (conversation artifact) + approved decisions (compressed English prompt, KV-cache fixes + test sync, context/memory tool consolidation + schema trimming, single unified prompt without `strict_guardrails`, defer MCP `tool_search`).

## Global Constraints

- **KV-cache immutability:** Never mutate `messages[0]` (`system`/`developer`) mid-run or per turn; never inject sub-second clocks (`timeStyle: 'medium'`) into `messages[0]` or turn prefixes.
- **Language contract:** System instructions and tool schemas are written in terse English; user-facing replies match the user's language unless requested otherwise.
- **Single unified prompt:** No separate `strict_guardrails` tier per model; `isSubagent` receives a minimal read-only prompt omitting parent-only tools (`stage_message`, `manage_agents`, `zipply-visual`, `edit_file`, `user-prompt.md`).
- **Verification:** Run `npm run typecheck`, affected `node --test` suites, full `npm test`, and `npm run build` after completion.

---

### Task 1: Optimize `PromptProviders.ts`, `SystemPromptPipeline.ts`, and `SubagentManager.ts`

**Files:**
- Modify: `src/main/agent/core/PromptProviders.ts:1-311`
- Modify: `src/main/agent/services/SubagentManager.ts:27-36,100-105`
- Test: `tests/user-project-prompts.test.cjs`, `tests/subagent-team.test.cjs`, `tests/fs-tools.test.cjs`, `tests/terminal-tool.test.cjs`

**Interfaces:**
- Produces: Terse English `IdentityProvider`, `InteractionContractProvider`, `ToolStrategyProvider`, `CodeEditingRulesProvider`, `VerificationHonestyProvider`, `OutputStyleProvider`, `EnvironmentProvider`, `UserRulesProvider`, `ProjectRulesProvider`, `RoleInstructionsProvider`, `RuntimeContextProvider`.
- `EnvironmentProvider` (`session_static`) renders `OS`, `Shell`, `CWD`, `Date` (`YYYY-MM-DD (TZ)`), `Mode`, `Sandbox`, `Net`.
- `RuntimeContextProvider` (`runtime_dynamic`) renders ONLY truly dynamic per-turn fields (`Current time` only on time/schedule turns, `Code index` summary if present, `<planning_mode>`, `<read_only_mode>`). Returns `''` on normal turns so no redundant `runtime_context` wrapper is emitted.

- [ ] **Step 1: Update `PromptProviders.ts` with ultra-dense English sections, lean subagent path, and `session_static` mode/sandbox/date**
- [ ] **Step 2: Compact `rolePromptInstructions` in `SubagentManager.ts`** (remove duplicated read-only/data warnings already in subagent `IdentityProvider`).
- [ ] **Step 3: Run prompt unit checks (`user-project-prompts`, `subagent-team`) and confirm updated expectations.**

---

### Task 2: Fix KV-Cache Bugs, Dynamic Tail `visualPrompt`, `taskStateBlock` Pruning, and Protocol Caching

**Files:**
- Modify: `src/main/agent/core/AgentRunner.ts:210-248,455-565`
- Modify: `src/main/agent/core/VisualContext.ts:29-36`
- Modify: `src/main/agent/core/ContextCompactor.ts:49-112,171-218`
- Modify: `src/main/agent/core/OutputTruncator.ts:8-13`
- Modify: `src/main/agent/services/chat/completionsProtocol.ts:24-43`
- Modify: `src/main/agent/core/AgentBase.ts:3-15` (optional `isTimeSensitiveTurn?: boolean` / `hasVerificationTools?: boolean`)

**Interfaces:**
- `AgentRunner.run`: Never appends `visualPrompt` to `modelMessages[0]`; injects `visualPrompt` into the non-persisted `zipply_runtime_context` tail message (`runtimeMessage` appended after `lastRealUserIdx` or attached only at turn end without rewriting `messages[0]`).
- `ContextCompactor.shouldEmitTaskState(state, realUserCount)`: omits empty single-turn `<agent_task_state_json>` when `realUserCount <= 1` and `constraints`, `acceptanceCriteria`, `confirmedFacts`, `userCorrections`, `checksSummary`, `nextStep` are all empty.
- `ContextCompactor.compactAsync`: applies a cost-aware soft observation masking threshold (`softMaskThreshold = Math.min(budget, 80_000)`) with strictly idempotent masking placeholders so long 1M-context sessions prune stale tool bodies without breaking prefix identity across rounds.
- `completionsProtocol.ts`: fixes `supportsPromptCacheKey` regex to `/^(?:(?:openai[-/])?(?:gpt-|o[134])|codex)/i`, applies `applyAnthropicCacheControl` for Anthropic & Gemini models on `isOpenRouter || config.authMode === 'zipply'`, and passes `session_id` on OpenRouter when `config.sessionId` is present.

- [ ] **Step 1: Update `AgentRunner.ts` to keep `messages[0]` immutable and place `visualPrompt` + dynamic tail cleanly without invalidating Turn 1 prefix on Turn 2.**
- [ ] **Step 2: Update `ContextCompactor.ts` and `OutputTruncator.ts`** (`20_000` maxChars / `180` maxLines, soft 80k observation masking threshold, omit trivial single-turn `taskStateBlock`).
- [ ] **Step 3: Update `completionsProtocol.ts`** (GPT-6 `prompt_cache_key`, Zipply/OpenRouter Anthropic & Gemini `cache_control`, OpenRouter `session_id`).
- [ ] **Step 4: Run `agent-task-state.test.cjs` and `agent-reliability.test.cjs` after syncing assertions.**

---

### Task 3: Consolidate 5 Context & Memory Tools into `context_search` and `project_memory`

**Files:**
- Modify: `src/main/agent/tools/context/ContextSearchTool.ts` (absorb `expand` & `related` actions)
- Delete: `src/main/agent/tools/context/ExpandChunkTool.ts`, `src/main/agent/tools/context/RelatedContextTool.ts`
- Modify: `src/main/agent/tools/context/SessionMemoryTools.ts` (replace `RecordMemoryTool` & `SessionRecallTool` with unified `ProjectMemoryTool` named `project_memory`)
- Modify: `src/main/services/AgentRunService.ts:266-285`
- Modify: `src/main/agent/services/SubagentManager.ts:27-36` (`SAFE_TOOLS` includes `'context_search'` and `'project_memory'`)
- Modify: `src/main/services/context/ChunkCompressor.ts:30` (`use context_search(action="expand", chunk_id="...")`)
- Modify: `src/renderer/src/chat-live.ts:94-165`, `src/renderer/src/subagent-view.ts:35-39`

**Interfaces:**
- `ContextSearchTool` (`name: 'context_search'`): `action?: 'search' | 'expand' | 'related'` (defaults to `'search'` when `query` is passed so existing calls work seamlessly!).
- `ProjectMemoryTool` (`name: 'project_memory'`): `action: 'recall' | 'record_decision' | 'record_area'`. `getExecutionPolicy(args)` returns `read`/`mutates: false` for `'recall'` and rejects `record_*` when `accessMode === 'read-only'` (so read-only subagents can safely recall without mutating!).

- [ ] **Step 1: Implement unified `ContextSearchTool` (`search | expand | related`) and remove `ExpandChunkTool.ts` & `RelatedContextTool.ts`.**
- [ ] **Step 2: Implement `ProjectMemoryTool` (`recall | record_decision | record_area`) with read-only enforcement on writes.**
- [ ] **Step 3: Wire `AgentRunService.ts`, `SubagentManager.ts`, `ChunkCompressor.ts`, `chat-live.ts`, and `subagent-view.ts`.**
- [ ] **Step 4: Update & run `tests/code-context-memory.test.cjs` and `tests/code-context-retriever.test.cjs`.**

---

### Task 4: Tighten & Deduplicate All Remaining Tool Schemas

**Files:**
- Modify: `src/main/agent/core/ToolBase.ts:6-20` (make `ToolParameterDef.description` optional)
- Modify: `src/main/agent/core/ToolExecutor.ts:269-290` (emit `description` only when defined & non-empty)
- Modify: `src/main/agent/tools/StageMessageTool.ts`, `EditFileTool.ts`, `TerminalTool.ts`, `ScheduleTaskTool.ts`, `ReadFileTool.ts`, `WriteFileTool.ts`, `DeleteFileTool.ts`, `MoveFileTool.ts`, `ListDirTool.ts`, `FindFilesTool.ts`, `GrepFilesTool.ts`, `TavilySearchTool.ts`, `WebFetchTool.ts`, `AskUserTool.ts`, `src/main/agent/services/SubagentManager.ts`

- [ ] **Step 1: Make `ToolParameterDef.description` optional in `ToolBase.ts` and `ToolExecutor.ts`.**
- [ ] **Step 2: Deduplicate tool & parameter descriptions across all tools** (put concise `stage_message` phase rules inside `StageMessageTool.description`; drop tautological descriptions on boolean/enum params).
- [ ] **Step 3: Measure `ZipplyAgent` and full 18-tool schema JSON size; verify `fs-tools.test.cjs` (`< 9500` chars, target `< 7500` chars).**

---

### Task 5: Update Existing Tests, Add Regression Tests, and Full Verification

**Files:**
- Modify: `tests/agent-task-state.test.cjs`, `tests/fs-tools.test.cjs`, `tests/terminal-tool.test.cjs`, `tests/user-project-prompts.test.cjs`, `tests/subagent-team.test.cjs`, `tests/code-context-memory.test.cjs`, `tests/code-context-retriever.test.cjs`, `tests/request-optimization.test.cjs`

- [ ] **Step 1: Synchronize assertions in updated tests.**
- [ ] **Step 2: Add new regression tests covering:**
  - Byte-identical `messages[0]` across `visualPrompt` turns & multi-turn prefix stability,
  - `completionsProtocol` `prompt_cache_key` for `openai-gpt-6*`, `cache_control` for Zipply/OpenRouter Anthropic & Gemini, and `session_id` on OpenRouter,
  - Compactness thresholds for master prompt (`< 3600` chars), subagent prompt (`< 900` chars), and `ZipplyAgent` tool definitions (`< 7500` chars),
  - Unified `ContextSearchTool` (`search`/`expand`/`related`) and `ProjectMemoryTool` (`recall`/`record_decision`/`record_area` + read-only guard).
- [ ] **Step 3: Run `npm run typecheck`, full `npm test`, and `npm run build` and verify 0 errors.**
