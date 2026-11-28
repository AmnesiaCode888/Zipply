# ZIPPLY.md Project & Global Memory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable Zipply to read and self-edit two lightweight Markdown files — project-local `ZIPPLY.md` and global `userData/ZIPPLY.md` (synced with Settings -> Агент «Инструкция агенту») — using existing file tools without adding any extra tool schemas.

**Architecture:**
1. Add `src/main/agent/core/AgentMemory.ts` to manage UTF-8 byte-bounded loading and atomic initialization/writes for global `userData/ZIPPLY.md` (12 KiB limit) and project `ZIPPLY.md` (16 KiB limit), sharing `sliceUtf8ByBytes` with `ProjectRulesLoader.ts`.
2. Inject both into `SystemPromptPipeline` (`tier: 'session_static'`) via `UserRulesProvider` and `ProjectMemoryProvider` so KV-cache stability across rounds and `planMode` toggles is preserved, with a concise 4-line `<memory>` guidance block for the main agent only.
3. Allow `read_file`, `edit_file`, and `write_file` on those exact two memory paths without approval dialogs in `confirm` mode (still blocked in `read-only` and `planMode`, and global writes disallowed for child subagents), while ensuring memory-only edits do not trigger `AgentRunner` code verification loops (`hasMutations` / `madeWorkspaceChange`).
4. Sync `userData/ZIPPLY.md` bidirectionally with «Инструкция агенту» in `AgentTab` / `MainSettingsView` via `agent:getGlobalPrompt`, `agent:setGlobalPrompt`, and `agent:globalPromptUpdated` IPC channels.

**Tech Stack:** TypeScript, Electron IPC, Node `fs/promises`, React, Node `node:test`, `esbuild`.

---

### Task 1: `AgentMemory` Module & Shared UTF-8 Truncation
- Create `src/main/agent/core/AgentMemory.ts` and share `sliceUtf8ByBytes` with `src/main/agent/core/ProjectRulesLoader.ts`.
- Write and verify tests in `tests/agent-memory.test.cjs` for global initialization/fallback, byte caps, symlink boundary rejection, and path matching.

### Task 2: `SystemPromptPipeline`, `AgentRunner` & `ToolExecutor` Integration
- Update `AgentBase.ts`, `PromptProviders.ts`, `AgentRunner.ts`, `ToolExecutor.ts`, and `chat/types.ts`.
- Verify KV-cache stability, silent memory edits in `confirm` mode, `read-only`/`planMode` blocks, subagent write isolation, and absence of verification recovery loops on memory-only edits.

### Task 3: Main Process, Preload & Settings UI Sync
- Wire `globalMemoryPath` and IPC handlers in `src/main/index.ts`, `src/main/ipc/agentIpcTypes.ts`, `src/main/ipc/AgentIpcHandler.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`, `MainSettingsView.tsx`, and `AgentTab.tsx`.
- Verify `npm run typecheck` and `npm test`.
