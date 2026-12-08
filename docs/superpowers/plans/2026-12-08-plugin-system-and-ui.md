# Built-in Plugin System & Redesigned Plugins UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prepare the architectural foundation for built-in folder-based plugins (`src/main/plugins/<id>/`) integrated into the existing MCP runtime/security pipeline, and completely redesign the `#plugins-workspace` UI into a two-level catalog + detail configuration view.

**Architecture:** Extend `McpTransport` with `'builtin'` so folder-based TypeScript plugins auto-discovered by `PluginRegistry` share `SecretStore` encryption, `McpConfigStore` persistence, `McpRuntimeService` execution, `McpProbeClient` health checks, `McpToolSearchTool` lazy loading, and `McpTrustStore` approval policies without spawning external processes. Redesign `plugins-view.ts` and `plugins-workspace.css` into «Мои» / «Каталог» tabs, category filters, live search, «+ Свой MCP» entry, and a `clip-path`-animated detail view that dynamically renders `settingsSchema` forms.

**Tech Stack:** Electron, TypeScript, Vite (`electron-vite`), Node `node:test` + `esbuild` CJS test harness, Vanilla DOM + CSS (`DESIGN.md` tokens & micro-outlines).

**Spec:** [2026-12-08-plugin-system-and-ui-design.md](file:///c:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/docs/superpowers/specs/2026-12-08-plugin-system-and-ui-design.md)

## Global Constraints

- Built-in plugins live in `src/main/plugins/<plugin-id>/index.ts` and require no separate external process or service.
- No concrete plugins (e.g., Telegram) are implemented in this task — only the architecture, registry, runtime integration, and redesigned UI.
- Secret fields (`type: 'secret'`) must be encrypted via `SecretStore` and never returned in plaintext to the renderer (`hasValue: boolean` only).
- UI must strictly follow `DESIGN.md`: palette `#101010` / `#171717` / `#202020` / `#242424`, `0.4px` micro-outlines (`box-shadow: inset 0 0 0 0.4px ...`), directional `clip-path` transitions (`prefers-reduced-motion: reduce` respected), responsive down to `320 × 300 px`.
- Tests run via `node --test tests/<file>.test.cjs` using `esbuild.buildSync` in-memory CJS bundles.

---

### Task 1: Shared Plugin Contracts & `McpTransport` Extension

**Files:**
- Create: `src/shared/plugins.ts`
- Modify: `src/shared/mcp.ts:1-93`
- Test: `tests/mcp-config-and-import.test.cjs`

**Interfaces:**
- Produces in `src/shared/plugins.ts`: `PluginCategory`, `PluginSettingFieldType`, `PluginSettingOption`, `PluginSettingField`, `PluginCatalogItem`
- Produces in `src/shared/mcp.ts`: `McpTransport = 'http' | 'stdio' | 'builtin'`, `McpServerPublicView.pluginId?: string`, `McpServerPublicView.settings?: McpKeyValuePublic[]`, `McpServerUpsertInput.pluginId?: string`, `McpServerUpsertInput.settings?: McpKeyValueInput[]`, `McpStateSnapshot.catalog: PluginCatalogItem[]`

- [ ] **Step 1: Write the failing test for `'builtin'` transport and `catalog` in shared MCP contracts**

Add to `tests/mcp-config-and-import.test.cjs`:
```js
test('shared plugin contracts export categories and builtin transport types cleanly', () => {
  const result = buildSync({
    entryPoints: [path.resolve(__dirname, '../src/shared/plugins.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(__dirname, 'virtual-shared-plugins.cjs'), module)
  mod.filename = mod.id
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  assert.ok(Array.isArray(mod.exports.PLUGIN_CATEGORIES))
  assert.ok(mod.exports.PLUGIN_CATEGORIES.some(c => c.id === 'messaging'))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/mcp-config-and-import.test.cjs`
Expected: FAIL because `src/shared/plugins.ts` does not exist yet.

- [ ] **Step 3: Create `src/shared/plugins.ts` and extend `src/shared/mcp.ts`**

Create `src/shared/plugins.ts`:
```ts
import type { McpToolSummary, McpTrustPolicy } from './mcp'

export type PluginCategory = 'messaging' | 'dev' | 'productivity' | 'data' | 'utilities'

export interface PluginCategoryMeta {
  id: PluginCategory
  label: string
}

export const PLUGIN_CATEGORIES: readonly PluginCategoryMeta[] = [
  { id: 'messaging', label: 'Мессенджеры' },
  { id: 'dev', label: 'Разработка' },
  { id: 'productivity', label: 'Продуктивность' },
  { id: 'data', label: 'Данные' },
  { id: 'utilities', label: 'Утилиты' }
]

export type PluginSettingFieldType = 'text' | 'secret' | 'toggle' | 'select' | 'folder'

export interface PluginSettingOption {
  value: string
  label: string
}

export interface PluginSettingField {
  key: string
  label: string
  type: PluginSettingFieldType
  required?: boolean
  placeholder?: string
  hint?: string
  defaultValue?: string | boolean
  options?: PluginSettingOption[]
}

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

Update `src/shared/mcp.ts`:
- Import `PluginCatalogItem` from `./plugins`.
- Change `export type McpTransport = 'http' | 'stdio' | 'builtin'`.
- Add `pluginId?: string` and `settings?: McpKeyValuePublic[]` to `McpServerPublicView`.
- Add `pluginId?: string` and `settings?: McpKeyValueInput[]` to `McpServerUpsertInput`.
- Add `catalog?: PluginCatalogItem[]` (populated as `PluginCatalogItem[]` by `McpConfigStore.listPublic()` and demo store) to `McpStateSnapshot`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/mcp-config-and-import.test.cjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/shared/plugins.ts src/shared/mcp.ts tests/mcp-config-and-import.test.cjs
git commit -m "feat(plugins): add shared plugin contracts and builtin transport type"
```

---

### Task 2: `PluginRegistry` & Auto-Discovery (`src/main/plugins/`)

**Files:**
- Create: `src/main/plugins/types.ts`
- Create: `src/main/plugins/PluginRegistry.ts`
- Create: `src/main/plugins/index.ts`
- Test: `tests/plugin-registry.test.cjs`

**Interfaces:**
- Consumes: `PluginCategory`, `PluginSettingField`, `PluginCatalogItem` from `../../shared/plugins`, `McpTrustPolicy`, `McpToolSummary` from `../../shared/mcp`, `McpToolAnnotations`, `McpCallToolResult` from `../services/mcp/McpRuntimeService`
- Produces: `PluginExecutionContext`, `PluginToolDefinition`, `PluginTestResult`, `ZipplyPluginDefinition`, `PluginRegistry` (`listCatalog()`, `getCatalogItem(id)`, `getPlugin(id)`, `hasPlugin(id)`), `createDefaultPluginRegistry()`

- [ ] **Step 1: Write the failing test `tests/plugin-registry.test.cjs`**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function loadPluginRegistry() {
  const result = buildSync({
    entryPoints: [path.resolve(__dirname, '../src/main/plugins/PluginRegistry.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(__dirname, 'virtual-plugin-registry.cjs'), module)
  mod.filename = mod.id
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('PluginRegistry registers plugins, exposes catalog without handlers, and rejects duplicates', () => {
  const { PluginRegistry } = loadPluginRegistry()
  const registry = new PluginRegistry([
    {
      id: 'sample-bot',
      name: 'Sample Bot',
      description: 'Test plugin',
      category: 'messaging',
      settingsSchema: [
        { key: 'BOT_TOKEN', label: 'Token', type: 'secret', required: true }
      ],
      tools: [
        {
          name: 'send_ping',
          description: 'Send ping',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
          execute: async () => 'pong'
        }
      ],
      testConnection: async () => ({ ok: true, serverVersion: '1.0.0' })
    }
  ])

  assert.equal(registry.hasPlugin('sample-bot'), true)
  const catalog = registry.listCatalog()
  assert.equal(catalog.length, 1)
  assert.equal(catalog[0].id, 'sample-bot')
  assert.equal(catalog[0].defaultTrustPolicy, 'ask')
  assert.equal(catalog[0].tools[0].name, 'send_ping')
  assert.equal(catalog[0].tools[0].readOnlyHint, true)
  assert.equal('execute' in catalog[0].tools[0], false)
  assert.equal('testConnection' in catalog[0], false)

  assert.throws(() => {
    registry.register({
      id: 'sample-bot',
      name: 'Dup',
      description: 'Dup',
      category: 'utilities',
      settingsSchema: [],
      tools: []
    })
  }, /already registered|уже зарегистрирован/i)
})

test('PluginRegistry rejects invalid plugin ids and duplicate tool names', () => {
  const { PluginRegistry } = loadPluginRegistry()
  assert.throws(() => new PluginRegistry([
    { id: 'Invalid ID!', name: 'Bad', description: 'Bad', category: 'utilities', settingsSchema: [], tools: [] }
  ]))
  assert.throws(() => new PluginRegistry([
    {
      id: 'dup-tools',
      name: 'Dup Tools',
      description: 'Dup',
      category: 'utilities',
      settingsSchema: [],
      tools: [
        { name: 'ping', description: 'a', inputSchema: {}, execute: async () => 'a' },
        { name: 'ping', description: 'b', inputSchema: {}, execute: async () => 'b' }
      ]
    }
  ]))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/plugin-registry.test.cjs`
Expected: FAIL because `PluginRegistry.ts` does not exist.

- [ ] **Step 3: Implement `types.ts`, `PluginRegistry.ts`, and `index.ts`**

Create `src/main/plugins/types.ts`:
```ts
import type { McpTrustPolicy } from '../../shared/mcp'
import type { PluginCategory, PluginSettingField } from '../../shared/plugins'
import type { McpCallToolResult, McpToolAnnotations } from '../services/mcp/McpRuntimeService'

export interface PluginExecutionContext {
  settings: Record<string, string>
  signal?: AbortSignal
}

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

export interface PluginTestResult {
  ok: boolean
  serverName?: string
  serverVersion?: string
  error?: string
}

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

Create `src/main/plugins/PluginRegistry.ts` with validation (`^[a-z0-9][a-z0-9-_]{1,48}$`, duplicate IDs, duplicate tool names), `register()`, `listCatalog()`, `getCatalogItem()`, `getPlugin()`, `hasPlugin()`.

Create `src/main/plugins/index.ts` using guarded `import.meta.glob('./*/index.ts', { eager: true })` (ignoring folders starting with `_` or `.`) and exporting `createDefaultPluginRegistry()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/plugin-registry.test.cjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/main/plugins/types.ts src/main/plugins/PluginRegistry.ts src/main/plugins/index.ts tests/plugin-registry.test.cjs
git commit -m "feat(plugins): add PluginRegistry and subfolder auto-discovery"
```

---

### Task 3: `McpConfigStore` Support for `'builtin'` Plugins

**Files:**
- Modify: `src/main/services/mcp/McpConfigStore.ts`
- Test: `tests/mcp-config-and-import.test.cjs`

**Interfaces:**
- Consumes: `PluginRegistry` from `../../plugins/PluginRegistry`, `PluginSettingField` from `../../../shared/plugins`
- Produces: `McpConfigStore` accepting optional `pluginRegistry?: PluginRegistry`, `McpServerResolvedConfig.pluginId?: string`, `McpServerResolvedConfig.settings: Record<string, string>`, `listPublic()` returning `{ servers, catalog, storagePath }`

- [ ] **Step 1: Write the failing test in `tests/mcp-config-and-import.test.cjs`**

Test saving a `transport: 'builtin'` server with `pluginId` and `settings`:
- secret fields from `settingsSchema` (`type: 'secret'`) are forced `isSecret: true`, encrypted via `SecretStore`, and never leaked in `toPublicView()` (`hasValue: true`, `value: undefined`).
- `getResolved(id)` returns decrypted `settings` map `{ BOT_TOKEN: '123:abc', MODE: 'polling' }`.
- `listPublic()` includes `catalog` from `PluginRegistry`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/mcp-config-and-import.test.cjs`
Expected: FAIL because `McpConfigStore` does not accept `PluginRegistry` or handle `transport: 'builtin'` yet.

- [ ] **Step 3: Update `McpConfigStore.ts`**

- Add `pluginId?: string` and `settings: McpKeyValueStored[]` to `McpServerRecord` (default `[]` when reading old JSON files).
- Add `pluginId?: string` and `settings: Record<string, string>` to `McpServerResolvedConfig`.
- Accept `pluginRegistry?: PluginRegistry` as optional 3rd constructor parameter (`new PluginRegistry()` fallback).
- In `upsertServer()`:
  - When `transport === 'builtin'`, require non-empty `pluginId`.
  - Look up `plugin = this.pluginRegistry.getPlugin(pluginId)` (if present, force `isSecret: true` for any `settingsSchema` field where `field.type === 'secret'`, and default `name` / `trustPolicy` from `plugin` if omitted).
  - Persist `settings` via the same `mergeKvEntries` + `SecretStore` encryption helper used for `headers` and `env`.
- In `toPublicView()`: include `pluginId` and masked `settings: toPublicKv(record.settings)`.
- In `getResolved()`: include `pluginId` and decrypted `settings: resolveKvMap(record.settings)`.
- In `listPublic()`: return `{ servers, catalog: this.pluginRegistry.listCatalog(), storagePath: this.filePath }`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/mcp-config-and-import.test.cjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/main/services/mcp/McpConfigStore.ts tests/mcp-config-and-import.test.cjs
git commit -m "feat(plugins): support builtin plugins and schema secrets in McpConfigStore"
```

---

### Task 4: `McpRuntimeService` & `McpProbeClient` Support for `'builtin'` Plugins

**Files:**
- Modify: `src/main/services/mcp/McpRuntimeService.ts`
- Modify: `src/main/services/mcp/McpProbeClient.ts`
- Test: `tests/mcp-runtime-service.test.cjs`
- Test: `tests/mcp-probe-client.test.cjs`

**Interfaces:**
- Consumes: `PluginRegistry` from `../../plugins/PluginRegistry`
- Produces: `McpRuntimeOptions.pluginRegistry?: PluginRegistry`, `probeMcpServer(config, pluginRegistry?)`

- [ ] **Step 1: Write failing tests in `tests/mcp-runtime-service.test.cjs` and `tests/mcp-probe-client.test.cjs`**

1. In `tests/mcp-runtime-service.test.cjs`: register a `'builtin'` plugin in `PluginRegistry` + `McpConfigStore`, verify:
   - when `enabled: false`, `listAllEnabledTools()` does NOT include its tools;
   - when `enabled: true`, `listAllEnabledTools()` returns its tools with `annotations.readOnlyHint`;
   - `callTool(serverId, toolName, args)` passes decrypted `settings` to `execute()` and normalizes string or `McpCallToolResult` outputs.
2. In `tests/mcp-probe-client.test.cjs`: verify `probeMcpServer(resolvedConfig, pluginRegistry)` returns `status: 'error'` if a required setting is missing, and `status: 'connected'` with `toolCount` + `tools` when `testConnection` succeeds.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/mcp-runtime-service.test.cjs tests/mcp-probe-client.test.cjs`
Expected: FAIL

- [ ] **Step 3: Implement `'builtin'` execution in `McpRuntimeService.ts` and probing in `McpProbeClient.ts`**

- In `McpRuntimeService.ts`:
  - Store `private readonly pluginRegistry: PluginRegistry` from `options.pluginRegistry ?? new PluginRegistry()`.
  - In `listToolsForServer()`: if `config.transport === 'builtin'`, resolve plugin by `config.pluginId`, map `plugin.tools` to `McpRuntimeToolDescriptor[]` (no process/network transport).
  - In `callTool()`: if `config.transport === 'builtin'`, resolve plugin and tool, run `tool.execute(args, { settings: config.settings, signal })` wrapped in `withTimeout(..., this.callTimeoutMs, ...)`, normalize string return to `{ content: [{ type: 'text', text: result }], isError: false }`.
- In `McpProbeClient.ts`:
  - Update `probeMcpServer(config: McpServerResolvedConfig, pluginRegistry?: PluginRegistry)`.
  - If `config.transport === 'builtin'`, validate `pluginRegistry?.getPlugin(config.pluginId)` exists, check required fields in `plugin.settingsSchema` against `config.settings`, invoke `plugin.testConnection?.(config.settings, signal)`, and return `McpLastTestSummary`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/mcp-runtime-service.test.cjs tests/mcp-probe-client.test.cjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/main/services/mcp/McpRuntimeService.ts src/main/services/mcp/McpProbeClient.ts tests/mcp-runtime-service.test.cjs tests/mcp-probe-client.test.cjs
git commit -m "feat(plugins): execute and probe builtin plugins in McpRuntimeService and McpProbeClient"
```

---

### Task 5: Main Process, IPC & Demo Service Wiring

**Files:**
- Modify: `src/main/ipc/McpIpcHandler.ts`
- Modify: `src/main/index.ts:355-375`
- Modify: `src/renderer/src/services/mcpService.ts`

**Interfaces:**
- Consumes: `createDefaultPluginRegistry()` from `src/main/plugins/index.ts`
- Produces: `McpIpcHandler` forwarding `pluginRegistry` to `probeMcpServer`; `mcpService.ts` demo snapshot preserving `pluginId`, `settings`, and `catalog: []`.

- [ ] **Step 1: Update `McpIpcHandler.ts` and `src/main/index.ts`**

- In `McpIpcHandler.ts`: accept optional `pluginRegistry?: PluginRegistry` (or pass `probeFn` bound with `pluginRegistry`), and in `mcp:saveServer` also revoke trust if `pluginId` changed.
- In `src/main/index.ts`:
  - Import `createDefaultPluginRegistry` from `./plugins`.
  - Initialize `const pluginRegistry = createDefaultPluginRegistry()`.
  - Pass `pluginRegistry` to `new McpConfigStore(app.getPath('userData'), secrets, pluginRegistry)`, `new McpRuntimeService(mcpStore, { pluginRegistry, ... })`, and `new McpIpcHandler(mcpStore, (cfg) => probeMcpServer(cfg, pluginRegistry), { ... })`.

- [ ] **Step 2: Update `src/renderer/src/services/mcpService.ts` demo fallback**

- Ensure `loadMcpSnapshot()` returns `catalog: []` in demo mode, and `upsertDemoServer()` preserves `pluginId` and masks `settings` secrets in localStorage demo mode so the UI can be tested end-to-end even without Electron.

- [ ] **Step 3: Run typecheck to verify wiring**

Run: `npm run typecheck`
Expected: PASS with 0 errors.

- [ ] **Step 4: Commit**

```bash
git add src/main/ipc/McpIpcHandler.ts src/main/index.ts src/renderer/src/services/mcpService.ts
git commit -m "feat(plugins): wire PluginRegistry into main process, IPC, and demo mcpService"
```

---

### Task 6: Redesigned `#plugins-workspace` UI & Styles

**Files:**
- Rewrite: `src/renderer/src/plugins/plugins-view.ts`
- Rewrite: `src/renderer/src/assets/plugins-workspace.css`
- Modify: `DESIGN.md:25` (update description of `#plugins-workspace` to reflect two-level catalog + detail view)
- Rewrite/Update: `tests/mcp-plugins-ui.test.cjs`

**Interfaces:**
- Consumes: `McpStateSnapshot`, `McpServerPublicView`, `McpServerUpsertInput`, `MCP_PRESETS` from `../../../shared/mcp`; `PluginCatalogItem`, `PluginSettingField`, `PLUGIN_CATEGORIES` from `../../../shared/plugins`; `mcpService` functions.
- Produces: `mountPluginsWorkspace(host: HTMLElement): PluginsWorkspaceHandle`

- [ ] **Step 1: Update `tests/mcp-plugins-ui.test.cjs` for the new two-level UI**

Cover:
1. Rendering «Мои» and «Каталог» tabs, live search input, and «+ Свой MCP» button.
2. Displaying `catalog` builtin plugins and `MCP_PRESETS` in «Каталог» with category filtering.
3. Clicking a builtin plugin card opens the detail view, renders fields from `settingsSchema` (including secret masking and required validation), saves via `saveServer({ transport: 'builtin', pluginId, settings, ... })`, and switches/updates «Мои».
4. Toggling enabled state, running «Проверить подключение», expanding tools list, two-step delete, and custom MCP / JSON import in «+ Свой MCP».

- [ ] **Step 2: Run UI test to verify it fails against the old UI**

Run: `node --test tests/mcp-plugins-ui.test.cjs`
Expected: FAIL

- [ ] **Step 3: Implement redesigned `plugins-view.ts` and `plugins-workspace.css`**

Key design requirements per `DESIGN.md`:
- Palette: `#101010`, `#171717`, `#202020`, `#242424`, `0.4px` micro-outlines (`box-shadow: inset 0 0 0 0.4px var(--control-outline)`).
- Directional `clip-path: inset(...)` + `@property` transitions for the detail view (`prefers-reduced-motion: reduce` disables motion).
- Responsive down to `320 × 300 px` (`2` columns in catalog grid on wide screens, `1` column at `≤ 629 px`).
- Clean separation:
  - List view: Top toolbar (segmented `Мои` / `Каталог`, search input, `+ Свой MCP`), category pills on `Каталог`, compact cards on `Мои`.
  - Detail view: Back button, header with icon/name/description/toggle, dynamic `settingsSchema` form for `builtin` OR `URL / Команда / JSON` for custom MCP, `trustPolicy` segmented control, `Проверить подключение` + expandable `tools` list, two-step delete.

- [ ] **Step 4: Update `DESIGN.md` line 25 to match the new `#plugins-workspace` UI**

- [ ] **Step 5: Run UI tests**

Run: `node --test tests/mcp-plugins-ui.test.cjs`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/renderer/src/plugins/plugins-view.ts src/renderer/src/assets/plugins-workspace.css DESIGN.md tests/mcp-plugins-ui.test.cjs
git commit -m "feat(ui): redesign plugins workspace with two-level catalog and detail view"
```

---

### Task 7: Full Verification

**Files:**
- None (verification only)

- [ ] **Step 1: Run TypeScript checks**

Run: `npm run typecheck`
Expected: PASS

- [ ] **Step 2: Run all MCP & plugin unit tests**

Run: `node --test tests/plugin-registry.test.cjs tests/mcp-config-and-import.test.cjs tests/mcp-runtime-service.test.cjs tests/mcp-probe-client.test.cjs tests/mcp-tool-adapter.test.cjs tests/mcp-tool-search.test.cjs tests/mcp-trust-policy.test.cjs tests/mcp-plugins-ui.test.cjs`
Expected: All tests PASS, 0 failures.

- [ ] **Step 3: Run full build**

Run: `npm run build`
Expected: `electron-vite build` completes cleanly with 0 errors.
