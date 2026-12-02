# Subagent Team Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Завершить реализацию команды сабагентов первого релиза (роли `explorer` и `reviewer` только для чтения) до полного соответствия проектной спецификации и [DESIGN.md](DESIGN.md): расширить модель статусов/почты/бюджета, исправить гонки и доставку сообщений, перевести карточку сабагента на компоненты ленты и плавные анимации, доработать обзор команды в правой панели и интеграцию с `RunJournal` для безопасного восстановления после перезапуска, а также покрыть всё unit-, renderer- и Electron E2E-тестами.

**Architecture:** В репозитории уже создан базовый каркас (`SubagentManager`, `manage_agents` / `team_message` / `team_list`, событие `subagent_update`, `subagent-view.ts`, `workspace-agents-view.ts`, `PersistedSubagentBlock`, 3 unit-теста в `tests/subagent-team.test.cjs`), который сейчас проходит `npm run typecheck` и `npm test` (192/192). Оставшаяся работа делится на 7 последовательных задач: (1) расширение shared-контрактов и обратной совместимости валидации, (2) жёсткие лимиты дочернего бюджета в `RunBudget` и учёт расхода, (3) полноценный mailbox с видимостью peer-сообщений родителю, очередями, лимитами, обнаружением deadlock/таймаута, починкой `zipply_context_snapshot` при `followup` и адаптацией системного промпта для сабагентов, (4) карточка в ленте на базе `createActionRow` и анимаций из `DESIGN.md`, (5) полноценная вкладка «Субагенты» в правой панели, (6) структурированное сохранение без опоры на DOM-атрибут и восстановление команды через `RunJournal`, (7) полная матрица unit + Playwright renderer + Electron restart E2E-тестов.

**Tech Stack:** TypeScript, Electron (main / preload / renderer), Node `node:test` + `esbuild`, Playwright (`playwright-core`), CSS/WAAPI без внешних UI-фреймворков.

**Spec:** Исходная спецификация пользователя в текущем диалоге + [DESIGN.md](DESIGN.md) + [AGENTS.md](AGENTS.md).

## Global Constraints

- Релиз 1 включает только read-only роли `explorer` («Исследователь») и `reviewer` («Ревьюер»); изменение файлов сабагентами и вложенные сабагенты (`depth > 1`) остаются вне этого релиза (но идентификаторы `parentId`, `rootRunId`, `depth` проектируются сразу с расчётом на будущее дерево).
- Изолированная рабочая память: дочерний `Blackboard` не должен распространять состояние в родительский; обмен только через `SubagentManager`.
- Все 6+1 статусов карточки: `queued` («Ожидает»), `running` («Работает»), `waiting_reply` («Ожидает ответа»), `completed` («Завершён»), `failed` («Ошибка»), `cancelled` («Остановлен»), `interrupted` («Прерван» после перезапуска).
- На старте одновременно не более `MAX_ACTIVE = 3` работающих сабагента на основной запуск (конфигурируемо); лишние задачи ставятся в очередь со статусом `queued`.
- Обратная совместимость сохранённых чатов: старые чаты без `subagent`-блоков и чаты с уже записанными v1 `subagent`-блоками должны проходить `isValidChatSessions` и `normalizeChatSession`.
- Дизайн и анимации по [DESIGN.md](DESIGN.md): тёмные поверхности (`#202020` / `#171717`, тонкая обводка `#303030`), раскрытие за `170 мс` / `cubic-bezier(0.36, 0.04, 0.25, 1)`, полное отключение анимаций при `prefers-reduced-motion: reduce`, сохранение позиции прокрутки ленты при чтении вверх.
- Весь пользовательский текст интерфейса и системных сообщений — на русском языке, стилистика и тональность — как в текущем приложении.

---

## Текущее состояние (что уже есть и проверено)

- `src/shared/subagents.ts`, `src/shared/agentEvents.ts`, `src/shared/chatSession.ts`, `src/shared/chatValidation.ts` — базовые типы `SubagentSnapshot` (`running | completed | failed | cancelled`), событие `subagent_update`, `PersistedSubagentBlock`.
- `src/main/agent/services/SubagentManager.ts` — `spawn`, `list`, `wait`, `send`, `followup`, `stop`, `cancelAll`, `close`, `TeamMessageTool`, `TeamControlTool`.
- `src/main/services/AgentRunService.ts`, `src/main/ipc/AgentIpcHandler.ts`, `src/preload/index.ts`, `src/preload/index.d.ts` — привязка команды к запуску, `agent:cancelSubagent`, `beforeTeamFinal`, `consumeAgentMessages`.
- `src/main/agent/core/AgentRunner.ts`, `src/main/agent/core/PromptProviders.ts`, `src/main/agent/services/chat/types.ts` — `roleInstructions`, `consumeAgentMessages`, `beforeTeamFinal`.
- `src/renderer/src/subagent-view.ts`, `src/renderer/src/chat-live.ts`, `src/renderer/src/services/chatPersistence.ts`, `src/renderer/src/workspace-agents-view.ts`, `src/renderer/src/assets/chat.css` — минимальный прототип карточки, сериализация через `dataset.subagent`, базовый список в правой панели.
- `tests/subagent-team.test.cjs` — 3 unit-теста на `SubagentManager`.

## Карта изменяемых и создаваемых файлов

- **Modify:** `src/shared/subagents.ts` — статусы, tree-ID (`parentId`, `rootRunId`, `depth`), `roleLabel`, `constraints`, `currentActivity`, `SubagentMailboxMessage`, расширенный `SubagentActivity`, `usage`, `elapsedMs`, `rounds`, `normalizeSubagentSnapshot`.
- **Modify:** `src/shared/chatValidation.ts` — валидация расширенной схемы `PersistedSubagentBlock` с сохранением совместимости для v1.
- **Modify:** `src/main/agent/core/RunBudget.ts` — жёсткий лимит токенов отдельного сабагента (`maxOwnTokens`) и резервы.
- **Modify:** `src/main/agent/core/AgentBase.ts` & `src/main/agent/core/PromptProviders.ts` — флаг `isSubagent` и изоляция промпта дочерних агентов (без parent-only инструкций про `manage_agents`, `edit_file`, `terminal`, `stage_message`, `zipply-visual`).
- **Modify:** `src/main/agent/core/AgentRunner.ts` — корректный `publishHistory()` + сохранение `reasoningContent`/`responsesOutput` при `consumeAgentMessages`/`beforeTeamFinal`, защита от потери сообщений в финальной фазе.
- **Modify:** `src/main/agent/services/SubagentManager.ts` — очередь `queued`, mailbox с `id`/`delivered`/`deliveredAt`, передача peer-сообщений родителю, лимиты очередей/парных обменов, `team_wait` и обнаружение deadlock, `name`/`constraints`/`context`/`token_limit` в `spawn`, массив адресатов в `send`, распаковка `zipply_context_snapshot` при `followup`, учёт `usage`/`elapsedMs`/`rounds`.
- **Modify:** `src/main/agent/core/RunJournal.ts` & `src/main/services/AgentRunService.ts` — запись состояния команды в журнал запуска и включение результатов детей в `reconcileDiskState` при безопасном возобновлении.
- **Modify:** `src/renderer/src/subagent-view.ts` & `src/renderer/src/assets/chat.css` — карточка уровня продукта на `createActionRow`, 6+1 статусов, компактное состояние с последним действием, отдельные секции «Действия» и «Сообщения», раскрываемые длинные итоги, учёт `usage` (с `≈`), инкрементальное обновление DOM без `replaceChildren()`, плавное раскрытие и `prefers-reduced-motion`, хранение снимка в `WeakMap` вместо `dataset.subagent`.
- **Modify:** `src/renderer/src/chat-live.ts` — синхронизация сохранённого статуса при отмене, сохранение скролла при прокрутке вверх, передача актуальных событий в обзор команды.
- **Modify:** `src/renderer/src/services/chatPersistence.ts` — чтение снимка из `getSubagentSnapshot()`, перевод активных статусов в `interrupted` («Прерван») при восстановлении, дедупликация сообщений по `id`.
- **Modify:** `src/renderer/src/workspace-agents-view.ts` — полноценный обзор команды (роль, статус, задача, текущее действие, расход, кнопка остановки, быстрый переход к карточке).
- **Create:** `tests/run-budget.test.cjs` — unit-тесты на `RunBudget` (резерв, жёсткий лимит ребёнка, древовидный итог, `estimated`).
- **Modify:** `tests/subagent-team.test.cjs` — расширение unit-тестов (очередь 3+, peer-видимость родителю, multi-send, лимиты обменов, deadlock, таймаут `ответ пока не получен`, `followup` после компакции, `RunJournal` reconciliation).
- **Modify:** `tests/e2e/demo-renderer.test.cjs` — Playwright E2E-тесты для карточки сабагента, компактного/раскрытого вида, сохранения скролла, узкого окна, `reduced-motion`, переключения чатов и вкладки «Субагенты».
- **Modify:** `tests/e2e/electron-chat-storage.test.cjs` — Electron E2E-тест на восстановление завершённых и прерванных (`interrupted`) сабагентов и переписки после перезапуска без дублей.

---

### Task 1: Расширение shared-контрактов команды и обратной совместимости валидации

**Files:**
- Modify: `src/shared/subagents.ts:1-21`
- Modify: `src/shared/chatValidation.ts:50-64`
- Test: `tests/subagent-team.test.cjs`

**Interfaces:**
- Consumes: `AgentUsage` из `src/shared/agentEvents.ts`.
- Produces: `SubagentStatus`, `SubagentRole`, `SubagentActivityKind`, `SubagentActivity`, `SubagentMailboxMessage`, `SubagentSnapshot`, `SUBAGENT_ROLE_LABELS`, `normalizeSubagentSnapshot` в `src/shared/subagents.ts`; совместимая функция `isBlock` в `src/shared/chatValidation.ts`.

- [ ] **Step 1: Написать падающий тест на нормализацию v1/v2 снимков и валидацию новых статусов и полей в `tests/subagent-team.test.cjs`**

Добавить в конец `tests/subagent-team.test.cjs` helper загрузки TS-модулей (`loadModule`) и тест:

```js
function loadTs(relPath) {
  const file = path.resolve(relPath)
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(file, module)
  mod.filename = file
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, file)
  return mod.exports
}

test('subagent snapshot normalization and chat validation accept both v1 and v2 snapshots', () => {
  const { normalizeSubagentSnapshot } = loadTs('src/shared/subagents.ts')
  const { isValidChatSessions } = loadTs('src/shared/chatValidation.ts')

  const v1Block = {
    type: 'subagent',
    id: 'blk_1',
    agent: {
      id: 'sub_1',
      role: 'explorer',
      name: 'Исследователь',
      task: 'Проверить цикл',
      color: 2,
      status: 'running',
      activities: [{ id: 'a1', kind: 'tool', text: 'Читаю · AgentRunner.ts', status: 'completed' }]
    }
  }
  const normalized = normalizeSubagentSnapshot(v1Block.agent, { interrupted: true })
  assert.equal(normalized.status, 'interrupted')
  assert.equal(normalized.parentId, 'parent')
  assert.equal(normalized.roleLabel, 'Исследователь')
  assert.deepEqual(normalized.messages, [])

  const v2Block = {
    type: 'subagent',
    id: 'blk_2',
    agent: {
      id: 'sub_2',
      parentId: 'parent',
      rootRunId: 'run_1',
      depth: 1,
      role: 'reviewer',
      roleLabel: 'Ревьюер',
      name: 'Отмена и память',
      task: 'Проверить отмену',
      constraints: ['Только чтение'],
      color: 1,
      status: 'waiting_reply',
      currentActivity: 'Ждёт ответа от Исследователя',
      activities: [{ id: 'a2', kind: 'tool', text: 'Читаю RunJournal.ts', toolName: 'read_file', label: 'Читаю', target: 'RunJournal.ts', toolIcon: 'document', status: 'completed', createdAt: 10 }],
      messages: [{ id: 'm1', fromId: 'sub_2', fromName: 'Отмена и память', toId: 'parent', toName: 'Родитель', content: 'Нужно проверить', createdAt: 11, delivered: true, deliveredAt: 12 }],
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, estimated: true, complete: false },
      elapsedMs: 1200,
      rounds: 2,
      createdAt: 5,
      updatedAt: 15
    }
  }
  assert.equal(isValidChatSessions([{ id: 's1', title: 'Тест', createdAt: 1, updatedAt: 2, messages: [{ id: 'msg1', role: 'assistant', blocks: [v1Block, v2Block] }] }]), true)
})
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `node --test tests/subagent-team.test.cjs`
Expected: FAIL (`normalizeSubagentSnapshot is not a function` / validation false on `waiting_reply`).

- [ ] **Step 3: Обновить `src/shared/subagents.ts` и `src/shared/chatValidation.ts`**

Полностью заменить `src/shared/subagents.ts`:

```ts
import type { AgentUsage } from './agentEvents'

export type SubagentStatus =
  | 'queued'
  | 'running'
  | 'waiting_reply'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export type SubagentRole = 'explorer' | 'reviewer'
export type SubagentActivityKind = 'tool' | 'message' | 'result'

export const SUBAGENT_ROLE_LABELS: Record<SubagentRole, string> = {
  explorer: 'Исследователь',
  reviewer: 'Ревьюер'
}

export const SUBAGENT_PALETTE_SIZE = 6

export interface SubagentActivity {
  id: string
  kind: SubagentActivityKind
  text: string
  toolName?: string
  label?: string
  target?: string
  toolIcon?: string
  detail?: string
  status?: 'running' | 'completed' | 'error'
  createdAt?: number
}

export interface SubagentMailboxMessage {
  id: string
  fromId: string
  fromName: string
  toId: string
  toName: string
  content: string
  createdAt: number
  delivered: boolean
  deliveredAt?: number
}

export interface SubagentSnapshot {
  id: string
  parentId: string
  rootRunId: string
  depth: number
  role: SubagentRole
  roleLabel: string
  name: string
  task: string
  constraints?: string[]
  color: number
  status: SubagentStatus
  currentActivity?: string
  activities: SubagentActivity[]
  messages: SubagentMailboxMessage[]
  usage?: AgentUsage
  elapsedMs?: number
  rounds?: number
  result?: string
  createdAt: number
  updatedAt: number
}

const ACTIVE_STATUSES = new Set<SubagentStatus>(['queued', 'running', 'waiting_reply'])

export function isSubagentActiveStatus(status: SubagentStatus): boolean {
  return ACTIVE_STATUSES.has(status)
}

export function normalizeSubagentSnapshot(
  raw: Partial<SubagentSnapshot> & Pick<SubagentSnapshot, 'id' | 'role' | 'name' | 'task' | 'color' | 'status' | 'activities'>,
  options?: { interrupted?: boolean }
): SubagentSnapshot {
  const role: SubagentRole = raw.role === 'reviewer' ? 'reviewer' : 'explorer'
  const roleLabel = typeof raw.roleLabel === 'string' && raw.roleLabel.trim()
    ? raw.roleLabel.trim()
    : SUBAGENT_ROLE_LABELS[role]
  const rawStatus: SubagentStatus = raw.status
  const status: SubagentStatus = options?.interrupted && ACTIVE_STATUSES.has(rawStatus)
    ? 'interrupted'
    : rawStatus
  const activities = Array.isArray(raw.activities)
    ? raw.activities.map(item => (options?.interrupted && item.status === 'running'
        ? { ...item, status: 'error' as const }
        : { ...item }))
    : []
  const seenMessages = new Set<string>()
  const messages: SubagentMailboxMessage[] = []
  if (Array.isArray(raw.messages)) {
    for (const msg of raw.messages) {
      if (!msg || typeof msg.id !== 'string' || seenMessages.has(msg.id)) continue
      seenMessages.add(msg.id)
      messages.push({ ...msg })
    }
  }
  const now = Date.now()
  return {
    id: raw.id,
    parentId: typeof raw.parentId === 'string' && raw.parentId ? raw.parentId : 'parent',
    rootRunId: typeof raw.rootRunId === 'string' ? raw.rootRunId : '',
    depth: typeof raw.depth === 'number' && Number.isInteger(raw.depth) && raw.depth >= 1 ? raw.depth : 1,
    role,
    roleLabel,
    name: raw.name,
    task: raw.task,
    ...(Array.isArray(raw.constraints) && raw.constraints.length ? { constraints: [...raw.constraints] } : {}),
    color: ((Number.isInteger(raw.color) ? raw.color : 0) % SUBAGENT_PALETTE_SIZE + SUBAGENT_PALETTE_SIZE) % SUBAGENT_PALETTE_SIZE,
    status,
    ...(typeof raw.currentActivity === 'string' && raw.currentActivity.trim() ? { currentActivity: raw.currentActivity } : {}),
    activities,
    messages,
    ...(raw.usage ? { usage: { ...raw.usage } } : {}),
    ...(typeof raw.elapsedMs === 'number' ? { elapsedMs: raw.elapsedMs } : {}),
    ...(typeof raw.rounds === 'number' ? { rounds: raw.rounds } : {}),
    ...(typeof raw.result === 'string' ? { result: raw.result } : {}),
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now
  }
}
```

В `src/shared/chatValidation.ts` обновить валидацию `value.type === 'subagent'` (добавив `isAgentUsage`, `isSubagentMailboxMessage`, валидацию новых статусов и опциональных полей v2):

```ts
function isAgentUsage(value: unknown): boolean {
  const isCount = (count: unknown): boolean => typeof count === 'number' && Number.isFinite(count) && count >= 0
  return isRecord(value) &&
    isCount(value.promptTokens) &&
    isCount(value.completionTokens) &&
    isCount(value.totalTokens) &&
    (value.cachedTokens === undefined || isCount(value.cachedTokens)) &&
    optionalType(value.complete, 'boolean') &&
    optionalType(value.estimated, 'boolean') &&
    optionalType(value.estimateMethod, 'string')
}

function isSubagentMailboxMessage(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.fromId === 'string' && typeof value.fromName === 'string' &&
    typeof value.toId === 'string' && typeof value.toName === 'string' &&
    typeof value.content === 'string' &&
    typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) &&
    typeof value.delivered === 'boolean' &&
    optionalType(value.deliveredAt, 'number')
}
```

И внутри `isBlock(value)`:

```ts
  if (value.type === 'subagent') {
    const a = value.agent
    return isRecord(a) && typeof a.id === 'string' && typeof a.name === 'string' && typeof a.task === 'string' &&
      optionalType(a.parentId, 'string') && optionalType(a.rootRunId, 'string') &&
      (a.depth === undefined || (typeof a.depth === 'number' && Number.isInteger(a.depth) && a.depth >= 1)) &&
      optionalType(a.roleLabel, 'string') && optionalType(a.currentActivity, 'string') &&
      (a.constraints === undefined || (Array.isArray(a.constraints) && a.constraints.every(item => typeof item === 'string'))) &&
      ['explorer', 'reviewer'].includes(String(a.role)) &&
      ['queued', 'running', 'waiting_reply', 'completed', 'failed', 'cancelled', 'interrupted'].includes(String(a.status)) &&
      typeof a.color === 'number' && Number.isInteger(a.color) && a.color >= 0 && a.color < 6 &&
      optionalType(a.result, 'string') &&
      optionalType(a.elapsedMs, 'number') &&
      (a.rounds === undefined || (typeof a.rounds === 'number' && Number.isInteger(a.rounds) && a.rounds >= 0)) &&
      optionalType(a.createdAt, 'number') && optionalType(a.updatedAt, 'number') &&
      (a.usage === undefined || isAgentUsage(a.usage)) &&
      (a.messages === undefined || (Array.isArray(a.messages) && a.messages.length <= 200 && hasUniqueIds(a.messages, isSubagentMailboxMessage))) &&
      Array.isArray(a.activities) && a.activities.length <= 250 && a.activities.every(item => isRecord(item) && typeof item.id === 'string' && typeof item.text === 'string' &&
        optionalType(item.toolName, 'string') && optionalType(item.label, 'string') && optionalType(item.target, 'string') &&
        optionalType(item.toolIcon, 'string') && optionalType(item.detail, 'string') && optionalType(item.createdAt, 'number') &&
        ['tool', 'message', 'result'].includes(String(item.kind)) && (item.status === undefined || ['running', 'completed', 'error'].includes(String(item.status))))
  }
```

- [ ] **Step 4: Запустить проверки**

Run: `npm run typecheck && node --test tests/subagent-team.test.cjs`
Expected: PASS (все 4 теста в `subagent-team.test.cjs` + чистый `typecheck`).

- [ ] **Step 5: Коммит**

```bash
git add src/shared/subagents.ts src/shared/chatValidation.ts tests/subagent-team.test.cjs
git commit -m "feat(subagents): extend shared snapshot, mailbox, status, and validation contracts"
```

---

### Task 2: Жёсткий дочерний лимит и точный/приблизительный учёт расхода в `RunBudget`

**Files:**
- Modify: `src/main/agent/core/RunBudget.ts:27-215`
- Create: `tests/run-budget.test.cjs`

**Interfaces:**
- Consumes: `AgentUsage` (`src/shared/agentEvents.ts`), `ChatResponseUsage` (`src/main/agent/services/chat/types.ts`).
- Produces: `RunBudget` с параметром `maxOwnTokens?: number` в конструкторе, методом `getOwnLimitTokens(): number | undefined`, `isOwnTokenLimitExceeded(): boolean`, `remainingOwnTokens(): number`, и обновлённой сигнатурой `tryReserveChild(requestedReserve?: number, childHardLimitTokens?: number): RunBudgetReservation | null` (при передаче `childHardLimitTokens` или `requestedReserve` на дочернем экземпляре выставляется жёсткий лимит `maxOwnTokens`).

- [ ] **Step 1: Написать падающие тесты в `tests/run-budget.test.cjs`**

```js
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function loadBudget() {
  const file = path.resolve('src/main/agent/core/RunBudget.ts')
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(file, module)
  mod.filename = file
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, file)
  return mod.exports
}

test('RunBudget enforces hard per-child token cap and frees unspent reserve on release', () => {
  const { RunBudget } = loadBudget()
  const parent = new RunBudget({ maxTokens: 10_000 })
  const first = parent.tryReserveChild(2_000, 1_500)
  assert.ok(first)
  assert.equal(first.budget.getOwnLimitTokens(), 1_500)
  assert.equal(parent.remainingTokens(), 8_000)

  first.budget.recordUsage({ promptTokens: 900, completionTokens: 600, totalTokens: 1_500, complete: true })
  assert.equal(first.budget.isOwnTokenLimitExceeded(), true)
  assert.equal(first.budget.isTokenLimitExceeded(), true)
  assert.equal(parent.isTokenLimitExceeded(), false)

  first.release()
  assert.equal(parent.remainingTokens(), 8_000)
  assert.deepEqual(parent.getTreeUsage(), { promptTokens: 900, completionTokens: 600, totalTokens: 1_500, complete: true })
})

test('RunBudget enforces child hard cap even when parent has no total limit and tracks estimated usage', () => {
  const { RunBudget } = loadBudget()
  const parent = new RunBudget({})
  const child = parent.tryReserveChild(undefined, 500)
  assert.ok(child)
  assert.equal(child.budget.getOwnLimitTokens(), 500)

  child.budget.recordUsage(undefined, { promptTokens: 400, completionTokens: 120, totalTokens: 520, complete: false })
  assert.equal(child.budget.isTokenLimitExceeded(), true)
  const usage = child.budget.getUsage()
  assert.equal(usage.estimated, true)
  assert.equal(usage.complete, false)
  assert.equal(parent.getTreeUsage().estimated, true)
})
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `node --test tests/run-budget.test.cjs`
Expected: FAIL (`first.budget.getOwnLimitTokens is not a function`).

- [ ] **Step 3: Доработать `src/main/agent/core/RunBudget.ts`**

Добавить в `RunBudget`:
1. Поле `private readonly maxOwnTokens?: number` и опцию `maxOwnTokens?: number` в конструкторе (`typeof options.maxOwnTokens === 'number' && options.maxOwnTokens > 0 ? Math.floor(options.maxOwnTokens) : undefined`).
2. Методы:
   - `getOwnLimitTokens(): number | undefined { return this.maxOwnTokens }`
   - `isOwnTokenLimitExceeded(): boolean { return this.maxOwnTokens !== undefined && Math.max(this.ownUsage.totalTokens, this.ownBudgetTokens) >= this.maxOwnTokens }`
   - `remainingOwnTokens(): number { return this.maxOwnTokens === undefined ? Number.POSITIVE_INFINITY : Math.max(0, this.maxOwnTokens - Math.max(this.ownUsage.totalTokens, this.ownBudgetTokens)) }`
3. В `isTokenLimitExceeded()`:
   ```ts
   isTokenLimitExceeded(): boolean {
     if (this.isOwnTokenLimitExceeded()) return true
     const limit = this.root.maxTokens
     if (typeof limit !== 'number' || limit <= 0) return false
     return Math.max(this.root.treeUsage.totalTokens, this.root.treeBudgetTokens) >= limit
   }
   ```
4. В `tryReserveChild(requestedReserve?: number, childHardLimitTokens?: number)`:
   - При отсутствии `root.maxTokens`: создавать `new RunBudget({ parent: this, reservedTokens: 0, maxOwnTokens: childHardLimitTokens })`.
   - При наличии `root.maxTokens`: если передан `childHardLimitTokens`, ограничивать `effectiveChildCap = Math.min(childHardLimitTokens, available)` (или `reserve`, если `childHardLimitTokens === undefined` и `requestedReserve !== undefined`, иначе `Math.min(available, Math.max(reserve, Math.floor(limit * 0.25)))` чтобы один сабагент не съел весь общий бюджет). Передать `maxOwnTokens: effectiveChildCap` в `new RunBudget(...)`.
   - При `recordUsage`, когда `this.ownUsage.totalTokens` не получил `totalTokens` от провайдера (вместо `addTotal = 0` при `!usage`), сохранять оценочное `totalTokens` в `ownUsage`/`treeUsage` или оставлять точное `complete: false, estimated: true` и хранить `budgetTokens` — при этом добавить метод `getDisplayUsage(): AgentUsage`, который при `ownUsage.totalTokens === 0 && ownBudgetTokens > 0` подставляет `ownBudgetTokens` с `estimated: true, estimateMethod: 'serialized characters ÷ 3.2'`, чтобы UI всегда видел хотя бы оценку при отсутствии `usage` от провайдера!

- [ ] **Step 4: Запустить тесты и typecheck**

Run: `npm run typecheck && node --test tests/run-budget.test.cjs tests/subagent-team.test.cjs`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add src/main/agent/core/RunBudget.ts tests/run-budget.test.cjs
git commit -m "feat(budget): add per-child hard token caps and estimated display usage"
```

---

### Task 3: Полноценный почтовый ящик, очередь ожидания, deadlock-детектор, изоляция промпта и исправления `AgentRunner` / `SubagentManager`

**Files:**
- Modify: `src/main/agent/core/AgentBase.ts:3-12`
- Modify: `src/main/agent/core/PromptProviders.ts:43-122,199-211`
- Modify: `src/main/agent/core/AgentRunner.ts:144-152,622-642`
- Modify: `src/main/agent/services/SubagentManager.ts:1-256`
- Modify: `src/main/services/AgentRunService.ts:149-195`
- Test: `tests/subagent-team.test.cjs`

**Interfaces:**
- Consumes: `SubagentSnapshot`, `SubagentMailboxMessage`, `SUBAGENT_ROLE_LABELS` (`src/shared/subagents.ts`), `RunBudget.getDisplayUsage()` (`src/main/agent/core/RunBudget.ts`).
- Produces:
  - `SubagentManager`: очередь задач (`queued` при превышении `maxActive`, автозапуск в `drainQueue()`), `mailbox` со стабильными `id` и `delivered`/`deliveredAt`, дублирование peer-сообщений в `parentMessages`, `send(from, toOrList, content)` с поддержкой массива получателей, лимиты очереди на агента (`12`) и обменов на пару (`12`), `team_wait` для детей + граф ожидания с мгновенным обнаружением цикла (`deadlock`), возврат `{ timedOut, message: 'ответ пока не получен', agents, messages }` из `wait()`, распаковка `zipply_context_snapshot` в `followup()`, учёт `usage`/`elapsedMs`/`rounds` в `SubagentSnapshot`.
  - `AgentContext`: поля `isSubagent?: boolean`, `subagentConstraints?: string[]`, `subagentParentNotes?: string`.

- [ ] **Step 1: Написать падающие тесты в `tests/subagent-team.test.cjs`**

Добавить тесты на:
1. Очередь при `MAX_ACTIVE = 3`: 4-й агент создаётся в статусе `'queued'`, автоматически переходит в `'running'` после завершения одного из первых трёх.
2. Видимость peer-переписки для родителя и дедупликация по стабильному `id` / отметка `delivered: true` после доставки в `consumeAgentMessages`.
3. `manage_agents` с `action: "send"` для массива `agent_ids`, `action: "spawn"` с `name` и `constraints`, `action: "wait"` при таймауте (`timedOut: true`, текст `'ответ пока не получен'`).
4. Ограничение числа обменов на пару (`MAX_PAIR_EXCHANGES`) и обнаружение взаимной блокировки (agent A ждёт B, agent B ждёт A → `team_wait` немедленно завершается с сообщением о взаимном ожидании, без ожидания полного таймаута).
5. `followup` после компакции с `zipply_context_snapshot`: история дочернего агента разворачивается чисто без служебного сообщения `zipply_context_snapshot` в `requests[1].messages`.
6. Промпт дочернего агента не содержит инструкций `manage_agents`, `write_file`, `stage_message`, `zipply-visual`.

```js
test('4th subagent enters queued status and starts automatically when a slot frees up', async () => {
  const { SubagentManager } = load()
  const pending = []
  const transport = (_url, init) => new Promise((resolve, reject) => {
    pending.push({ resolve, reject })
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const team = new SubagentManager(() => {}, new AbortController().signal)
  const a1 = team.spawn('Задача 1', 'explorer', board(transport), { name: 'Один' })
  const a2 = team.spawn('Задача 2', 'explorer', board(transport), { name: 'Два' })
  const a3 = team.spawn('Задача 3', 'reviewer', board(transport), { name: 'Три' })
  const a4 = team.spawn('Задача 4', 'reviewer', board(transport), { name: 'Четыре' })
  assert.equal(a1.status, 'running')
  assert.equal(a4.status, 'queued')
  assert.equal(pending.length, 3)

  pending[0].resolve(answer({ content: 'Готово 1' }))
  await team.wait(a1.id, 5000)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(team.list().find(x => x.id === a4.id).status, 'running')
  assert.equal(pending.length, 4)

  for (let i = 1; i < pending.length; i++) pending[i].resolve(answer({ content: `Готово ${i + 1}` }))
  await team.wait(undefined, 5000)
  await team.close()
})

test('parent observes peer messages, multi-recipient send delivers once, and wait reports timeout', async () => {
  const { SubagentManager, TeamControlTool } = load()
  const pending = []
  const transport = (_url, init) => new Promise((resolve, reject) => {
    pending.push({ resolve, reject })
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const input = board(transport)
  const team = new SubagentManager(() => {}, new AbortController().signal)
  const control = new TeamControlTool(team)
  const first = team.spawn('A', 'explorer', input, { name: 'Архитектура', constraints: ['Не менять файлы'] })
  const second = team.spawn('B', 'reviewer', input, { name: 'Ревью' })
  team.send(first.id, second.id, 'Проверь RunJournal')

  const parentInbox = team.consumeParentMessages()
  assert.ok(parentInbox.some(text => text.includes('Проверь RunJournal')))
  assert.equal(team.list().find(x => x.id === second.id).messages[0].delivered, false)

  const multiRes = await control.execute(JSON.stringify({ action: 'send', agent_ids: [first.id, second.id], message: 'Уточните оба' }), input)
  assert.equal(multiRes.success, true)
  const waitRes = await control.execute(JSON.stringify({ action: 'wait', timeout_ms: 20 }), input)
  const parsed = JSON.parse(waitRes.formattedContent)
  assert.equal(parsed.timedOut, true)
  assert.match(parsed.message, /ответ пока не получен/)

  pending.forEach(p => p.resolve(answer({ content: 'Итог' })))
  await team.wait(undefined, 5000)
  await team.close()
})

test('mutual wait cycle is detected immediately as deadlock and child prompt omits parent-only tools', async () => {
  const { SubagentManager } = load()
  const requests = []
  const pending = []
  const transport = async (_url, init) => {
    const body = JSON.parse(init.body)
    requests.push(body)
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject })
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }
  const team = new SubagentManager(() => {}, new AbortController().signal)
  const a = team.spawn('A', 'explorer', board(transport))
  const b = team.spawn('B', 'reviewer', board(transport))

  await new Promise(r => setTimeout(r, 20))
  const sys = requests[0].messages[0].content
  assert.equal(sys.includes('manage_agents'), false)
  assert.equal(sys.includes('zipply-visual'), false)

  const waitA = team.waitForReply(a.id, b.id, 5000)
  const waitB = team.waitForReply(b.id, a.id, 5000)
  const resB = await waitB
  assert.equal(resB.deadlock, true)
  assert.match(resB.message, /взаимн/i)

  pending.forEach(p => p.resolve(answer({ content: 'ok' })))
  await waitA
  await team.close()
})
```

- [ ] **Step 2: Запустить тест и убедиться, что новые тесты падают**

Run: `node --test tests/subagent-team.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Обновить `AgentBase.ts`, `PromptProviders.ts`, `AgentRunner.ts`**

1. В `src/main/agent/core/AgentBase.ts` расширить `AgentContext`:
   ```ts
   isSubagent?: boolean
   subagentConstraints?: string[]
   ```
2. В `src/main/agent/core/PromptProviders.ts`:
   - `ToolStrategyProvider.render(context: AgentContext)`: при `context.isSubagent` возвращать краткую read-only стратегию без `write_file`/`edit_file`/`terminal`/`web_search`/`manage_agents`:
     ```ts
     if (context.isSubagent) {
       return `<tool_discipline>
     Работай только инструментами чтения и поиска (list_dir, find_files, grep_files, read_file с batch paths[] до 6 файлов) и командным обменом (team_message, team_list, team_wait).
     Сообщай о важных находках родителю и участникам через team_message; списки участников проверяй через team_list.
     </tool_discipline>`
     }
     ```
   - `CodeEditingRulesProvider.render(context: AgentContext)`: при `context.isSubagent` возвращать `null` (у ребёнка нет доступа на редактирование).
   - `OutputStyleProvider.render(context: AgentContext)`: при `context.isSubagent` возвращать краткий контракт отчёта (без `stage_message`, `zipply-visual` и лишних правил финального ответа пользователю):
     ```ts
     if (context.isSubagent) {
       return `<output_style>
     Пиши сжатый и точный рабочий отчёт для родителя: конкретные пути файлов, символы, факты, риски и ограничения проверки (что не удалось запустить или проверить).
     </output_style>`
     }
     ```
   - `RoleInstructionsProvider.render(context: AgentContext)`: если есть `context.subagentConstraints?.length`, добавлять список ограничений в блок `<subagent_role>`.
3. В `src/main/agent/core/AgentRunner.ts`:
   - В `agentContext` (строка 144) передавать `isSubagent: Boolean(roleInfo)` и при наличии `roleInfo` — `subagentConstraints: (agent.getRoleInstructions?.() as { role: string; instructions: string; constraints?: string[] } | null)?.constraints`.
   - В `AgentRunner.ts:622-642` (при пустом `response.toolCalls`):
     - Исправить `lateAgentMessages` и `beforeTeamFinal`: сохранять полную структуру `interimAssistant` (включая `reasoning_content` и `responsesOutput`), вызывать `await publishHistory()` перед `continue`, и не дублировать пустые текстовые пузыри.
     - Перед `stages.close()` (при завершении без ошибок) дополнительно проверять `drainSteers`, чтобы сообщения не зависали в очереди при выходе из цикла.

- [ ] **Step 4: Переработать `src/main/agent/services/SubagentManager.ts` и `src/main/services/AgentRunService.ts`**

Реализовать в `SubagentManager.ts`:
1. Константы: `DEFAULT_MAX_ACTIVE = 3`, `MAX_AGENTS = 24`, `MAX_MESSAGES = 100`, `MAX_QUEUE_PER_AGENT = 12`, `MAX_PAIR_EXCHANGES = 12`, `MAX_ACTIVITIES = 250`, `MAX_MESSAGE_LENGTH = 4000`, `SAFE_TOOLS = new Set(['read_file', 'list_dir', 'find_files', 'grep_files'])` (убрать `stage_message` из дочерних инструментов, чтобы не тратить раунды впустую).
2. `RecordState`:
   - `snapshot: SubagentSnapshot`
   - `controller: AbortController`
   - `inbox: SubagentMailboxMessage[]` (недоставленные сообщения с ID)
   - `history: AgentHistoryMessage[]`
   - `startConfig?: ChatConfig`, `startTools?: ToolBase[]`, `startBudget?: RunBudget`, `tokenLimit?: number`
   - `finalizing: boolean`
   - `waitingOn: Set<string>` (граф ожиданий для deadlock-детектора)
   - `running?: Promise<void>`
3. `spawn(task, role, board, options?: { name?: string; constraints?: string[]; context?: string; tokenLimit?: number })`:
   - Имя по умолчанию `role === 'reviewer' ? 'Ревьюер' : 'Исследователь'`, если передан `options?.name`, обрезать до 60 символов.
   - `constraints = options?.constraints?.filter(Boolean)`.
   - В начальную историю ребёнка добавлять `task` и при наличии `options?.context` блок `<parent_context>\n...\n</parent_context>`.
   - Если `activeCount() >= this.maxActive`: ставить `status: 'queued'`, сохранить `startConfig`/`startTools`/`startBudget`/`tokenLimit`, опубликовать `subagent_update` и вернуть снимок без немедленного запуска; в `finally` каждого запуска вызывать `this.drainQueue()`.
4. В `start(record, ...)`:
   - Резервировать бюджет: `budget?.tryReserveChild(record.tokenLimit, record.tokenLimit)`.
   - На событиях `AgentRunner`:
     - `tool_start`: добавлять/обновлять `SubagentActivity` со структурированными полями `{ id: event.callId, kind: 'tool', text, toolName: event.toolName, label: event.displayLabel || event.toolName, target: event.displayTarget, status: 'running', createdAt: Date.now() }` и обновлять `record.snapshot.currentActivity = text`.
     - `tool_result`: обновлять `item.status`, `item.detail = event.result.slice(0, 4000)`, `item.toolIcon = (event.data as { toolIcon?: string } | undefined)?.toolIcon`, обновлять `usage` из `reservation?.budget.getDisplayUsage()`.
     - `run_summary`: фиксировать `summary`, `record.snapshot.rounds = summary.rounds`, `record.snapshot.usage = reservation?.budget.getDisplayUsage() ?? summary.usage`, `record.snapshot.elapsedMs = summary.elapsedMs`.
     - `history`: разворачивать `zipply_context_snapshot` (как в `RunJournal.ts:153-159`), чтобы `record.history` при `followup()` никогда не содержал сырого JSON снимка!
   - Перед закрытием в `finally`: если `record.inbox.length > 0`, уведомлять `parentMessages` о недоставленных сообщениях в очереди (чтобы ни одно сообщение не пропало молча), ставить `finalizing = false`, обновлять `elapsedMs`, `usage`, `status` (`cancelled` / `failed` / `completed`), добавлять итоговый `activity` (`kind: 'result'`), очищать `waitingOn`, вызывать `drainQueue()`.
5. `send(from, toOrMany, content)`:
   - Принимает `string | string[]`; проверяет команду, длину `<= 4000`, лимит `MAX_MESSAGES`, очередь получателя `< MAX_QUEUE_PER_AGENT`, число обменов в паре `< MAX_PAIR_EXCHANGES`, и `!target.finalizing`.
   - Создаёт единый `SubagentMailboxMessage` (`id: randomUUID()`, `fromId`, `fromName`, `toId`, `toName`, `content`, `createdAt: Date.now()`, `delivered: false`).
   - Добавляет в `mailbox`, а в `record.snapshot.messages` источника и получателя (с единым `id`!), добавляет `activity` и:
     - Если получатель `'parent'` — кладёт в `parentMessages`.
     - Если оба участника сабагенты (`from !== 'parent' && to !== 'parent'`) — кладёт наблюдательную запись в `parentMessages` (`[Команда: ${fromName} → ${toName}]: ${content}`), чтобы родитель видел всю переписку.
   - Если получатель ждал ответа в `waitForReply`, пробуждает его (`this.emit('message:' + toId)`).
6. `consumeChildMessages(record)`:
   - Переводит `inbox` в `delivered: true, deliveredAt: Date.now()`, синхронизирует отметку доставки в `snapshot.messages` отправителя и получателя и публикует `subagent_update`.
7. `waitForReply(waiterId, targetId, timeoutMs, signal)` + `detectWaitCycle(from, target)`:
   - Проверяет достижимость `waiterId` из `targetId` по графу `waitingOn` (DFS). При цикле сразу возвращает `{ timedOut: false, deadlock: true, message: 'Обнаружено взаимное ожидание между агентами.' }`.
   - Иначе переводит `waiter.snapshot.status = 'waiting_reply'`, ставит `currentActivity = 'Ожидает ответа…'`, ждёт до `Math.min(timeoutMs, 15000)` либо получения сообщения от `targetId`, затем возвращает статус `'running'` и отчёт (`{ timedOut: true, deadlock: false, message: 'ответ пока не получен' }` при таймауте).
8. `TeamControlTool`:
   - Параметры: `name`, `constraints`, `context`, `token_limit`, `agent_ids` (array of strings) для `send`.
   - `list` возвращает `{ agents: [...], recentMessages: team.listRecentMessages(20) }`.
   - `wait` возвращает `{ timedOut, message: timedOut ? 'ответ пока не получен' : 'готово', agents, recentMessages }`.
   - Для детей добавить `TeamWaitTool` (`team_wait(from_id, timeout_ms)`) с обнаружением deadlock и переходом в `waiting_reply`.
9. В `AgentRunService.ts` обновить `beforeTeamFinal` для отображения `recentMessages` и передачи `rootRunId: runId` в `new SubagentManager(send, controller.signal, { rootRunId: runId })`.

- [ ] **Step 5: Запустить все тесты и typecheck**

Run: `npm run typecheck && node --test tests/subagent-team.test.cjs tests/run-budget.test.cjs tests/agent-ipc-concurrency.test.cjs`
Expected: PASS.

- [ ] **Step 6: Коммит**

```bash
git add src/main/agent/core/AgentBase.ts src/main/agent/core/PromptProviders.ts src/main/agent/core/AgentRunner.ts src/main/agent/services/SubagentManager.ts src/main/services/AgentRunService.ts tests/subagent-team.test.cjs
git commit -m "feat(subagents): add team mailbox, queueing, peer visibility, deadlock detection, and child prompt isolation"
```

---

### Task 4: Карточка сабагента в ленте на базе компонентов таймлайна и анимаций `DESIGN.md`

**Files:**
- Modify: `src/renderer/src/subagent-view.ts`
- Modify: `src/renderer/src/chat-live.ts:154-198,403-460,849-858`
- Modify: `src/renderer/src/assets/chat.css:203-247,1889-1923`
- Test: `tests/e2e/demo-renderer.test.cjs`

**Interfaces:**
- Consumes: `SubagentSnapshot`, `normalizeSubagentSnapshot` (`src/shared/subagents.ts`), `createActionRow`, `TimelineActionRow` (`src/renderer/src/chat-timeline.ts`), `renderMarkdown` / `renderInlineMarkdown` (`src/renderer/src/markdown.ts`), `rollText` (`src/renderer/src/text-reel.ts`).
- Produces:
  - `createSubagentView(initial: SubagentSnapshot, onStop?: () => void, interrupted = false)` возвращающий `{ element, update(agent), getSnapshot(), stop() }`.
  - `getSubagentSnapshot(card: HTMLElement): SubagentSnapshot | undefined` (из `WeakMap`, без чтения/записи мегабайтного JSON в `dataset.subagent`).
  - Событие `window.dispatchEvent(new CustomEvent('zipply-subagent-change'))` или DOM-событие для синхронизации правой панели.

- [ ] **Step 1: Написать падающий Playwright renderer-тест в `tests/e2e/demo-renderer.test.cjs`**

Добавить E2E-сценарий в `tests/e2e/demo-renderer.test.cjs`:
- Проверяет появление `.subagent-card` с круглой эмблемой `.subagent-avatar` (палитра `data-color`), именем + ролью (`Исследователь · Архитектура`), статусом (`Работает`, `Ожидает ответа`, `Ожидает`, `Завершён`, `Ошибка`, `Остановлен`), текущей активностью и расходом (`≈150 ток.` при `estimated: true`).
- Проверяет компактное свёрнутое состояние: видно задачу, статус и последнее действие (`.subagent-last-action`), без раскрытия всего журнала.
- Проверяет раскрытие: две отдельные секции `Действия · N` (с `.activity-action` и иконками инструментов / кликабельным файлом) и `Сообщения · M` (`→ Родителю: ...`, `← Ревьюеру: ...`), плюс сворачиваемый длинный итог (`Показать полностью`) и сохранение открытого состояния длинного результата при последующем `subagent_update` (инкрементальное обновление DOM!).
- Проверяет сохранение позиции прокрутки, когда пользователь прокрутил чат вверх (`feed.scrollTop < -80`) и приходят новые `subagent_update`.
- Проверяет узкое окно (`420px`) и `prefers-reduced-motion: reduce`.

- [ ] **Step 2: Запустить этот тест через Playwright и убедиться, что он падает**

Run: `npm run build && node --test --test-name-pattern="subagent card" tests/e2e/demo-renderer.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Переписать `src/renderer/src/subagent-view.ts`**

Ключевые детали реализации:
1. Карта статусов:
   ```ts
   const STATUS_LABELS: Record<SubagentStatus, string> = {
     queued: 'Ожидает',
     running: 'Работает',
     waiting_reply: 'Ожидает ответа',
     completed: 'Завершён',
     failed: 'Ошибка',
     cancelled: 'Остановлен',
     interrupted: 'Прерван'
   }
   ```
2. Хранилище `const SNAPSHOTS = new WeakMap<HTMLElement, SubagentSnapshot>()` + `const CONTROLLERS = new WeakMap<HTMLElement, { stop: () => void }>()`, экспорт `getSubagentSnapshot(card)` и `triggerSubagentStop(card)`.
3. Шапка карточки:
   - `.subagent-avatar[data-color="0..5"]`
   - `.subagent-title-row`: `strong.subagent-name` + `span.subagent-role-sep` (`·`) + `span.subagent-role` (`Исследователь` / `Ревьюер`)
   - `.subagent-current`: короткая текущая деятельность под заголовком (при отсутствии — `agent.task`)
   - `.subagent-task-line`: краткая формулировка задачи в свёрнутом состоянии + `.subagent-last-action` (последнее действие/сообщение в одну строку с обрезкой `text-overflow: ellipsis`)
   - `.subagent-meta`: статус (`role="status"`), счётчик токенов (например `≈1.2k ток.` если `usage.estimated`, иначе `1.2k ток.`) + время `0.8с`, кнопка `Остановить` (видна при `isSubagentActiveStatus(status)` и наличии `onStop`).
4. Раскрытие и анимации (`DESIGN.md`):
   - Кнопка-переключатель `.subagent-toggle` с `.activity-chevron` и сводкой `Действия · N` / `Сообщения · M`, управляющая контейнером `.subagent-details` (`inert` + `ResizeObserver` + WAAPI `blockSize` + `clip-path: inset(...)` длительностью `170ms` и `cubic-bezier(0.36, 0.04, 0.25, 1)`, с отключением при `prefers-reduced-motion: reduce`).
5. Инкрементальное обновление DOM (никаких `replaceChildren` всего списка!):
   - Для `tool`-активностей: хранить `Map<string, { row: TimelineActionRow; detailBox?: HTMLElement; activity: SubagentActivity }>`.
     - Если `id` новый — создавать строку через `createActionRow({ label: activity.label || activity.text, target: activity.target }, resolveIcon(activity))` и вставлять в `<ul class="subagent-action-list activity-actions">`.
     - Если `id` уже есть — при изменении статуса/ошибки/иконки обновлять через `row.setStreaming(activity.status === 'running')`, `row.rewrite(...)`, `row.setResultDetails(...)`.
     - Если у действия есть `detail` (вывод), добавлять сворачиваемую детальную панель под строкой (`data-detail-id`), сохраняющую открытое состояние при последующих обновлениях!
   - Для `messages`: хранить `Map<string, HTMLLIElement>` по `message.id` (дедупликация!). Отображать направление (`→ Кому:` / `← От кого:`), текст и тихий бейдж доставки (`в очереди` / `доставлено`).
   - Для `result`: если итог > 280 символов или > 4 строк, показывать первые строки с кнопкой `Показать полностью` / `Свернуть`, рендеря текст через `renderMarkdown` (или безопасный текст с инлайн-форматированием).

- [ ] **Step 4: Обновить `src/renderer/src/chat-live.ts` и `src/renderer/src/assets/chat.css`**

1. В `chat-live.ts`:
   - В `settle()`: если есть активные сабагенты (`isSubagentActiveStatus(snapshot.status)`), вызывать `view.update({ ...snapshot, status: 'cancelled', result: snapshot.result || 'Остановлен.' })` через `view.getSnapshot()` (а не `dataset.subagent`) и уведомлять `onSubagentChange?.()`.
   - Убедиться, что при `subagent_update` карточка создаётся в текущем месте ответа (`consumePendingInto(view.element)`), а сам обработчик никогда не трогает `feed.scrollTop`.
   - При каждом `subagent_update` диспатчить событие `card.dispatchEvent(new CustomEvent('zipply-subagent-update', { bubbles: true }))` чтобы правая панель обновлялась мгновенно без тяжёлого `MutationObserver` на весь текст!
2. В `chat.css`:
   - Перевести `.subagent-card` на токены `var(--surface)` (`#202020`), `var(--outline)` (`#303030`), радиус `16px`.
   - Переопределить `.subagent-action-list.activity-actions` (`inline-size: auto; padding: 4px 0 6px 24px;`) чтобы строки `createActionRow` идеально ложились внутрь карточки.
   - Стилизовать 6+1 статусов (`.subagent-card[data-status='queued']`, `'waiting_reply'`, `'running'`, `'completed'`, `'failed'`, `'cancelled'`, `'interrupted'`), компактную строку последнего действия, секции «Действия» и «Сообщения», скруглённые кнопки без обводок, а также добавить все `.subagent-*` переходы/анимации в `@media (prefers-reduced-motion: reduce)` и адаптивность `@media (max-width: 520px)`.

- [ ] **Step 5: Собрать проект и прогнать E2E + typecheck**

Run: `npm run build && node --test --test-name-pattern="subagent card" tests/e2e/demo-renderer.test.cjs`
Expected: PASS.

- [ ] **Step 6: Коммит**

```bash
git add src/renderer/src/subagent-view.ts src/renderer/src/chat-live.ts src/renderer/src/assets/chat.css tests/e2e/demo-renderer.test.cjs
git commit -m "feat(ui): build timeline-integrated subagent card with incremental updates and DESIGN.md motion"
```

---

### Task 5: Полноценный обзор команды во вкладке «Субагенты» (`workspace-agents-view.ts`)

**Files:**
- Modify: `src/renderer/src/workspace-agents-view.ts:1-37`
- Modify: `src/renderer/src/assets/chat.css:239-246` (или `src/renderer/src/assets/workspace-panel.css`)
- Test: `tests/e2e/demo-renderer.test.cjs`

**Interfaces:**
- Consumes: `getSubagentSnapshot`, `triggerSubagentStop` (`src/renderer/src/subagent-view.ts`), `isSubagentActiveStatus`, `SUBAGENT_ROLE_LABELS` (`src/shared/subagents.ts`).
- Produces: `mountWorkspaceAgentsView(body: HTMLElement)` с обзором активной команды чата, фильтрацией/группировкой текущего и прошлых запусков, задачей, ролью, последним действием, расходом токенов, кнопкой остановки, переходом к карточке и корректной реакцией на переключение чатов.

- [ ] **Step 1: Написать падающий E2E-тест в `tests/e2e/demo-renderer.test.cjs`**

Проверить:
- Открытие правой панели и выбор вкладки «Субагенты».
- Отображение в списке всех участников текущего запуска (цветной аватар, имя, роль, задача, статус, расход), живое обновление при `subagent_update`.
- Переход по клику к карточке в ленте (с учётом `prefers-reduced-motion: reduce`).
- Остановку конкретного сабагента прямо из обзора команды.
- Переключение на другой чат обновляет список «Субагенты» под выбранный чат.

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run build && node --test --test-name-pattern="Субагенты" tests/e2e/demo-renderer.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Обновить `src/renderer/src/workspace-agents-view.ts` и стили**

Реализовать в `workspace-agents-view.ts`:
- Заголовок-сводка команды (`Работает: N · Завершено: M` + суммарные токены команды с пометкой `≈`, если хотя бы один агент оценочный).
- Подписка на `zipply-subagent-update` на `.chat-messages` + `MutationObserver` на `.chat-messages` (для переключения чатов и удаления/добавления `.subagent-card`, без `attributes` на всём дереве) с планированием через `requestAnimationFrame` (debounce 1 кадр при частых событиях).
- Для каждой `.subagent-card` читать `getSubagentSnapshot(card)`:
  - Кнопка перехода к карточке (клик скроллит `card.scrollIntoView({ block: 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' })`, раскрывает или фокусирует `.subagent-toggle`).
  - Внутри элемента списка: компактный аватар `28px` с `data-color`, строка «Имя · Роль» + статус, 1–2 строки задачи, текущая/последняя активность, расход, отдельная кнопка `Стоп` (через `triggerSubagentStop(card)` для активных статусов; `stopPropagation()` чтобы не скроллить).
- Добавить в CSS компактную вёрстку `.workspace-agent-item`, `.workspace-agent-summary`, `.workspace-agent-stop` (поддержка узкой ширины панели).

- [ ] **Step 4: Собрать и запустить тест**

Run: `npm run build && node --test --test-name-pattern="Субагенты" tests/e2e/demo-renderer.test.cjs`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add src/renderer/src/workspace-agents-view.ts src/renderer/src/assets/chat.css tests/e2e/demo-renderer.test.cjs
git commit -m "feat(ui): upgrade Субагенты workspace tab with live team overview, usage, and stop controls"
```

---

### Task 6: Структурированное сохранение, нормализация при перезапуске и `RunJournal` для команды

**Files:**
- Modify: `src/renderer/src/services/chatPersistence.ts:70-76,236-240`
- Modify: `src/main/agent/core/RunJournal.ts:28-43,139-165,350-450`
- Modify: `src/main/services/AgentRunService.ts:149-250`
- Test: `tests/subagent-team.test.cjs`
- Test: `tests/e2e/electron-chat-storage.test.cjs`

**Interfaces:**
- Consumes: `getSubagentSnapshot` (`src/renderer/src/subagent-view.ts`), `normalizeSubagentSnapshot` (`src/shared/subagents.ts`).
- Produces:
  - `RunJournalSubagentRecord` и поле `subagents?: RunJournalSubagentRecord[]` в `RunJournalRecord` (`src/main/agent/core/RunJournal.ts`).
  - `RunJournalStore.updateSubagents(sessionId, subagents, runId)` и секция `<subagent_team_state>` в `reconcileDiskState()`.
  - Структурированное сохранение и восстановление сабагентов без дубликатов сообщений и без повторного запуска инструментов.

- [ ] **Step 1: Написать падающие unit-тест (`tests/subagent-team.test.cjs`) и Electron E2E-тест (`tests/e2e/electron-chat-storage.test.cjs`)**

1. В `tests/subagent-team.test.cjs` добавить тест на `RunJournalStore`:
   - `startRun` → `updateSubagents` (один `completed` с `result`, один `running`) → `reconcileDiskState` помечает прерванного агента в `reconciliationNote` как прерванного и включает уже полученный `result` завершённого агента (чтобы при возобновлении родитель не запускал его заново).
   - Убедиться, что `manage_agents` / `team_message` / `team_list` не записываются как мутации, требующие повторения, и не вызывают повторных инструментов при возобновлении.
2. В `tests/e2e/electron-chat-storage.test.cjs` добавить сценарий перезапуска с сохранённой сессией, содержащей два `type: 'subagent'` блока: один `completed` с двумя сообщениями (одинаковые ID не дублируются), второй со статусом `running` (эмуляция падения/закрытия окна посреди работы). После перезапуска проверить:
   - Завершённая карточка и её сообщения восстановились без дублей.
   - Вторая карточка отображается со статусом «Прерван» (`data-status="interrupted"`), кнопка «Остановить» скрыта.
   - При последующем сохранении сессии статус в JSON фиксируется как `interrupted`, а не `running`.

- [ ] **Step 2: Запустить тесты и убедиться, что они падают**

Run: `node --test tests/subagent-team.test.cjs && npm run build && node --test tests/e2e/electron-chat-storage.test.cjs`
Expected: FAIL (`journal.updateSubagents is not a function` и `data-status="cancelled"` вместо `"interrupted"` / устаревший `running` при пересохранении).

- [ ] **Step 3: Обновить `chatPersistence.ts`, `RunJournal.ts`, `AgentRunService.ts`**

1. В `src/renderer/src/services/chatPersistence.ts`:
   - В `serializeContainerToMessages`: вместо `JSON.parse(subagent.dataset.subagent)` вызывать `getSubagentSnapshot(subagent)` (fallback на `dataset.subagent` только если контроллер отсутствует).
   - В `restoreMessagesToContainer`: прогонять `block.agent` через `normalizeSubagentSnapshot(block.agent, { interrupted: true })` (это автоматически переведёт любые `running`/`queued`/`waiting_reply` снимки в `interrupted`, починит вложенные зависшие `running`-действия и дедуплицирует `messages` по `id`), затем передавать нормализованный снимок в `createSubagentView(normalized, undefined, true)` — тогда при следующем `serializeContainerToMessages` в `WeakMap` уже лежит `status: 'interrupted'`, а не `'running'`!
2. В `src/main/agent/core/RunJournal.ts`:
   - Добавить интерфейс `RunJournalSubagentRecord`:
     ```ts
     export interface RunJournalSubagentRecord {
       id: string
       parentId: string
       name: string
       role: SubagentRole
       task: string
       status: SubagentStatus
       result?: string
       updatedAt: number
     }
     ```
   - Добавить опциональное поле `subagents?: RunJournalSubagentRecord[]` в `RunJournalRecord` (в `readUnsafe` валидировать опционально для совместимости со старыми журналами).
   - Добавить `updateSubagents(sessionId: string, subagents: RunJournalSubagentRecord[], runId?: string): Promise<void>`.
   - В `finishRun`: переводить оставшиеся в `record.subagents` активные записи (`queued`/`running`/`waiting_reply`) в `'interrupted'` или `'cancelled'` согласно `status`.
   - В `reconcileDiskState(record)`: если `record.subagents?.length`, добавить в `reconciliationNote` блок о состоянии команды:
     - какие сабагенты уже завершены (`completed`) и их краткий `result` (не перевыполнять их работу заново);
     - какие были прерваны и не завершены.
3. В `src/main/services/AgentRunService.ts`:
   - Подписать `SubagentManager` на сохранение сводки команды в `journal.updateSubagents(sessionId, ..., runId)` (с throttling/сериализацией очереди в `RunJournalStore`), когда сабагент создаётся или меняет терминальный/ключевой статус.

- [ ] **Step 4: Запустить тесты и пересборку**

Run: `npm run build && node --test tests/subagent-team.test.cjs tests/e2e/electron-chat-storage.test.cjs`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add src/renderer/src/services/chatPersistence.ts src/main/agent/core/RunJournal.ts src/main/services/AgentRunService.ts tests/subagent-team.test.cjs tests/e2e/electron-chat-storage.test.cjs
git commit -m "feat(persistence): persist subagent state structurally, normalize interrupted runs, and track team in RunJournal"
```

---

### Task 7: Полная матрица верификации и проверка всего набора тестов

**Files:**
- Modify: `tests/subagent-team.test.cjs`
- Modify: `tests/e2e/demo-renderer.test.cjs`

**Interfaces:**
- Consumes: все модули, реализованные в Tasks 1–6.
- Produces: полное покрытие сценариев из раздела «5. Проверки» спецификации и чистый прогон `npm run build`, `npm test`, `npm run test:e2e`.

- [ ] **Step 1: Проверить и дополнить тестовые сценарии недостающими кейсами из спецификации**

Убедиться, что покрыты все 7 требований проверки:
1. **Параллельная работа**: 3 одновременных агента + 4-й в очереди, совместная работа с родителем.
2. **Права доступа**: отсутствие `write_file`/`edit_file`/`delete_file`/`move_file`/`terminal`/`manage_agents` у сабагентов; изоляция дочернего `Blackboard`; запрет доставки сообщений в чужую команду (`other.send(...)`); игнорирование попыток повысить права через текст сообщения.
3. **Отмена**: отмена одного сабагента по `agent:cancelSubagent` (другие продолжают работу); отмена всего ответа родителя останавливает всю команду и очищает ресурсы.
4. **Доставка сообщений**: parent → child, child → parent, child → child (с видимостью для родителя), доставка в безопасный момент цикла без прерывания текущего инструмента, лимиты очереди/обменов, таймаут `ответ пока не получен`, deadlock-детектор, дедупликация сообщений по ID.
5. **Переключение чатов**: при наличии сабагентов в чате A и чате B переключение между чатами сохраняет карточки в своих чатах, не теряет обновления фонового чата и корректно переключает вкладку «Субагенты».
6. **Перезапуск**: завершённые карточки и переписка восстанавливаются, прерванные отображаются как «Прерван», `RunJournal` учитывает полученные результаты детей, инструменты не повторяются автоматически.
7. **Длинная лента и узкое окно**: при прокрутке ленты вверх новые события сабагентов не дёргают скролл вниз; при ширине окна `<= 520px` шапка карточки и правая панель перестраиваются без горизонтального скролла и наложений.

- [ ] **Step 2: Выполнить полную проверку сборки, типов и всех тестов**

Run:
1. `npm run build`
2. `npm test`
3. `npm run test:e2e`

Expected: все команды завершаются с кодом `0`, `0` упавших тестов, `0` пропущенных проверок.

- [ ] **Step 3: Финальный коммит верификации**

```bash
git add tests/subagent-team.test.cjs tests/e2e/demo-renderer.test.cjs
git commit -m "test(subagents): complete unit and e2e verification matrix for team release 1"
```

---

## Область следующего этапа (вне Релиза 1 — после приёмки Tasks 1–7)

Соответствует пункту 6 исходного предложения и не входит в данный план, чтобы не смешивать риски:
1. **Безопасный запуск проверок (read-only тесты/линтеры)**: разрешить `reviewer` запускать белый список проверочных команд в реальной песочнице Windows/Linux без доступа на запись.
2. **Исполнители с правом изменений**: наследование прав/подтверждений без эскалации, изоляция параллельных правок (worktree или блокировки файлов), учёт незакоммиченных изменений через `WorkspaceChangesService`, показ конфликтов и финальная проверка после объединения.
3. **Вложенная иерархия команд (`depth > 1`)** и **прямой ввод сообщения пользователем конкретному сабагенту** поверх готовых `parentId` / `rootRunId` / `mailbox`.

---

## Self-Review (проверка плана по спецификации)

1. **Покрытие спецификации**:
   - Карточка (аватар с логотипом и сохраняемой палитрой, имя+роль, 6+1 статусов, текущая деятельность, компактный вид с последним действием, раскрытие на компонентах ленты и иконках, раскрываемые длинные итоги, сохранение скролла, `DESIGN.md` и `reduced-motion`) → Task 1, Task 4.
   - Обзор команды в правой панели («Субагенты»: все участники, статусы, задачи, расход, остановка, переход к карточке) → Task 5.
   - Почтовый механизм (все 3 направления, видимость peer-сообщений родителю, безопасная доставка, `followup`, лимиты очередей/обменов/длины, таймаут `ответ пока не получен`, обнаружение deadlock) → Task 3.
   - Инструменты родителя (`spawn` с задачей/ролью/именем/ограничениями, `list`, `send` одному/нескольким, `wait`, `followup`, `stop`) и детей (`team_message`, `team_list`, `team_wait`) → Task 3.
   - `SubagentManager` отдельно от `AgentRunService`, изоляция `Blackboard` и контекста, отдельные события в `chat-live.ts` → уже частично в базе + доработано в Task 3, Task 4.
   - Сохранение и восстановление (структурированные данные без HTML-парсинга, `interrupted` после рестарта, `RunJournal` с учётом результатов детей, стабильные ID и отметки доставки) → Task 1, Task 6.
   - Бюджет и параллельность (до 3 активных + очередь `queued`, жёсткий лимит исполнителя в `RunBudget`, явный `≈` для оценки, отображение расхода на карточке и в панели) → Task 2, Task 3, Task 4, Task 5.
   - Проверки по всему чеклисту → Task 7.
2. **Заглушки**: отсутствуют (`TBD`/`TODO` не использованы).
3. **Согласованность типов**: `SubagentSnapshot`, `SubagentStatus`, `SubagentMailboxMessage`, `normalizeSubagentSnapshot`, `getSubagentSnapshot`, `RunBudget.tryReserveChild`, `RunJournalSubagentRecord` используют единые имена и сигнатуры во всех задачах.
