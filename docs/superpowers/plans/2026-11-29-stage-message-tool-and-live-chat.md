# Главная тулка сообщений этапов (`stage_message`) и живой ленты чата — План реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Реализовать первый базовый V2-инструмент `stage_message` (`StageMessageTool`), через который модель управляет карточками этапов («начало» → «переписать на итог») без показа самого инструмента в списке действий, и подключить живой чат рендерера к `window.api.agent`.

**Architecture:** `StageMessageTool` наследуется от `ToolBase` с флагом `hideFromActivity: true` и регистрируется по умолчанию в `ZipplyAgent`. `AgentRunner` перехватывает результаты `stage_message` (`stageControl`), ведёт активный `stageId`, эмитит события `stage_start`/`stage_rewrite` в `AgentEvent`, подавляет пользовательские `tool_*`-события этого инструмента и гарантированно закрывает незавершённый этап перед финальным стримингом. На клиенте общие примитивы ленты выносятся в `chat-timeline.ts` (переиспользуется в `chat-demo.ts` и `chat-live.ts`), а `composer.ts` / `chat-sessions.ts` выбирают живой запуск при наличии `window.api?.agent?.chat` и оставляют демо-режим для автономного браузерного превью.

**Tech Stack:** TypeScript, Electron IPC, `esbuild` + Node `node --test`, `electron-vite`, Playwright (`playwright-core`), CSS Web Animations API.

**Spec:** [2026-11-29-stage-message-tool-and-live-chat-design.md](file:///C:/Users/amnesia/Documents/ChatGPT/ZipplyCode/Zipply/docs/superpowers/specs/2026-11-29-stage-message-tool-and-live-chat-design.md)

## Global Constraints

- Минималистичная тёмная палитра интерфейса (`DESIGN.md`): `#101010`, `#171717`, `#202020`, без тяжёлых обводок и без нежелательного капса.
- Вызовы `stage_message` скрыты от пользовательского списка действий (`hideFromActivity: true`), но сохраняются в истории диалога LLM (`messages`).
- Карточка этапа без вложенных действий скрывает шеврон раскрытия и остаётся нераскрываемой до появления реальных рабочих тулов в будущих этапах разработки.
- Демо-режим в браузере без `window.api.agent` (включая все 23 текущих Playwright e2e-теста) должен работать без регрессий.
- Тесты проверяются строго после финала правки: `npm test`, `npm run typecheck`, `npm run test:e2e`.

---

### Task 1: Контракты `ToolBase`, `AgentEvent`, `StageMessageTool` и регистрация в `ZipplyAgent`

**Files:**
- Modify: `src/shared/agentEvents.ts:71-125`
- Modify: `src/main/agent/core/ToolBase.ts:33-41`
- Create: `src/main/agent/tools/StageMessageTool.ts`
- Modify: `src/main/agent/agents/ZipplyAgent.ts:1-19`
- Test: `tests/stage-message-tool.test.cjs`

**Interfaces:**
- Produces in `src/shared/agentEvents.ts`:
  - `AgentEvent` union members `{ type: 'stage_start'; stageId: string; message: string; roundId?: string; requestId?: string }` and `{ type: 'stage_rewrite'; stageId: string; message?: string; state: 'working' | 'done'; roundId?: string; requestId?: string }`
- Produces in `src/main/agent/core/ToolBase.ts`:
  - `ToolExecutionPolicy.hideFromActivity?: boolean`
- Produces in `src/main/agent/tools/StageMessageTool.ts`:
  - `export type StageMessageAction = 'start' | 'finish'`
  - `export interface StageControlPayload { action: StageMessageAction; message: string; previousResult?: string }`
  - `export class StageMessageTool extends ToolBase` (`name = 'stage_message'`)

- [ ] **Step 1: Write the failing test for `StageMessageTool` validation, execution, and `ZipplyAgent` registration**

```js
// tests/stage-message-tool.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('StageMessageTool validates action, message length, previous_result, and returns stageControl payload', async () => {
  const { StageMessageTool } = load('src/main/agent/tools/StageMessageTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const tool = new StageMessageTool()

  assert.equal(tool.name, 'stage_message')
  assert.deepEqual(tool.getExecutionPolicy(), {
    domain: 'meta',
    mutates: false,
    parallelSafe: false,
    cacheable: false,
    skipApproval: true,
    hideFromActivity: true
  })

  assert.match(tool.validate(JSON.stringify({ action: 'invalid', message: 'ok' })) || '', /action/i)
  assert.match(tool.validate(JSON.stringify({ action: 'start', message: '   ' })) || '', /message/i)
  assert.match(tool.validate(JSON.stringify({ action: 'start', message: 'a'.repeat(501) })) || '', /500/)
  assert.match(
    tool.validate(JSON.stringify({ action: 'finish', message: 'Готово', previous_result: 'Лишнее' })) || '',
    /previous_result/i
  )
  assert.equal(
    tool.validate(JSON.stringify({ action: 'start', message: 'Изучаю код.\nПроверю модули.', previous_result: 'Готово' })),
    null
  )

  const res = await tool.execute(
    JSON.stringify({ action: 'start', message: '  Изучаю   проект. \nПосмотрю модули.  ', previous_result: '  Первый шаг завершён. ' }),
    new Blackboard()
  )
  assert.equal(res.success, true)
  assert.deepEqual(res.data, {
    stageControl: {
      action: 'start',
      message: 'Изучаю проект. Посмотрю модули.',
      previousResult: 'Первый шаг завершён.'
    }
  })
})

test('ZipplyAgent registers stage_message by default and runAgent keeps it when extra tools are provided', async () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const agent = new ZipplyAgent()
  assert.ok(agent.getHandler('stage_message'))
  assert.equal(agent.getTools().some(t => t.name === 'stage_message'), true)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/stage-message-tool.test.cjs`
Expected: FAIL with cannot resolve `src/main/agent/tools/StageMessageTool.ts`.

- [ ] **Step 3: Add `hideFromActivity` to `ToolBase.ts` and stage events to `agentEvents.ts`**

Edit `src/main/agent/core/ToolBase.ts`:
```ts
export interface ToolExecutionPolicy {
  domain?: ToolDomain
  mutates: boolean
  parallelSafe: boolean
  cacheable: boolean
  /** False for tools with external side effects that do not modify workspace files. */
  modifiesFiles?: boolean
  skipApproval?: boolean
  /** True for control tools whose lifecycle renders directly as stage UI rather than action rows. */
  hideFromActivity?: boolean
}
```

Edit `src/shared/agentEvents.ts` (before `| { type: 'run_summary'... }`):
```ts
  | {
      type: 'stage_start'
      stageId: string
      message: string
      roundId?: string
      requestId?: string
    }
  | {
      type: 'stage_rewrite'
      stageId: string
      message?: string
      state: 'working' | 'done'
      roundId?: string
      requestId?: string
    }
```

- [ ] **Step 4: Create `src/main/agent/tools/StageMessageTool.ts` and register in `ZipplyAgent.ts`**

Create `src/main/agent/tools/StageMessageTool.ts`:
```ts
import type { Blackboard } from '../core/Blackboard'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'

export type StageMessageAction = 'start' | 'finish'

export interface StageControlPayload {
  action: StageMessageAction
  message: string
  previousResult?: string
}

const MAX_STAGE_TEXT_LENGTH = 500

function normalizeStageText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/gu, ' ').trim()
}

function parseStageArgs(argumentsJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(argumentsJson)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * StageMessageTool — primary Zipply V2 tool that lets the model open, update,
 * and rewrite visible stage messages without rendering itself as an action row.
 */
export class StageMessageTool extends ToolBase {
  get name(): string {
    return 'stage_message'
  }

  get description(): string {
    return 'Публикует или завершает видимое сообщение этапа работы для пользователя (не для финального ответа).'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      action: {
        type: 'string',
        description: "'start' — открыть новый этап с текстом message; 'finish' — переписать текущий открытый этап итоговым message и завершить его.",
        enum: ['start', 'finish'],
        required: true
      },
      message: {
        type: 'string',
        description: 'Короткое понятное сообщение пользователю (1–2 предложения, до 500 символов): что делается сейчас при start или итог этапа при finish.',
        minLength: 1,
        maxLength: MAX_STAGE_TEXT_LENGTH,
        required: true
      },
      previous_result: {
        type: 'string',
        description: 'Опциональный итог предыдущего незакрытого этапа при action=\'start\', чтобы переписать прошлый этап перед открытием нового.',
        maxLength: MAX_STAGE_TEXT_LENGTH
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'meta',
      mutates: false,
      parallelSafe: false,
      cacheable: false,
      skipApproval: true,
      hideFromActivity: true
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseStageArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы stage_message должны быть JSON-объектом.'
    if (args.action !== 'start' && args.action !== 'finish') {
      return 'Ошибка: поле action должно быть "start" или "finish".'
    }
    const message = normalizeStageText(args.message)
    if (!message) {
      return 'Ошибка: поле message не должно быть пустым.'
    }
    if (message.length > MAX_STAGE_TEXT_LENGTH) {
      return `Ошибка: поле message не должно превышать ${MAX_STAGE_TEXT_LENGTH} символов.`
    }
    if (args.previous_result !== undefined) {
      if (args.action !== 'start') {
        return 'Ошибка: поле previous_result поддерживается только для action="start".'
      }
      if (typeof args.previous_result !== 'string') {
        return 'Ошибка: поле previous_result должно быть строкой.'
      }
      if (normalizeStageText(args.previous_result).length > MAX_STAGE_TEXT_LENGTH) {
        return `Ошибка: поле previous_result не должно превышать ${MAX_STAGE_TEXT_LENGTH} символов.`
      }
    }
    return null
  }

  async execute(argumentsJson: string, _blackboard: Blackboard): Promise<ToolResult> {
    const args = parseStageArgs(argumentsJson)
    const validationError = this.validate(argumentsJson)
    if (!args || validationError) {
      return { formattedContent: validationError || 'Ошибка параметров stage_message.', error: true }
    }

    const action = args.action as StageMessageAction
    const message = normalizeStageText(args.message)
    const previousResult = action === 'start' ? normalizeStageText(args.previous_result) : ''
    const stageControl: StageControlPayload = {
      action,
      message,
      ...(previousResult ? { previousResult } : {})
    }

    return {
      formattedContent: action === 'start' ? 'Этап открыт.' : 'Этап завершён.',
      success: true,
      data: { stageControl }
    }
  }
}
```

Edit `src/main/agent/agents/ZipplyAgent.ts`:
```ts
import { AgentBase, AgentContext } from '../core/AgentBase'
import { SystemPromptPipeline } from '../core/SystemPromptPipeline'
import { StageMessageTool } from '../tools/StageMessageTool'

/**
 * ZipplyAgent — Master agent.
 */
export class ZipplyAgent extends AgentBase {
  constructor() {
    super()
    this.addTool(new StageMessageTool())
  }
...
```

- [ ] **Step 5: Run test to verify Task 1 passes**

Run: `node --test tests/stage-message-tool.test.cjs` and `$env:Path = ($env:Path -split ';' | Where-Object { $_ } | Select-Object -Unique) -join ';'; npm run typecheck`
Expected: PASS (`2/2`) and `typecheck` exit 0.

---

### Task 2: Машина состояний этапов в `AgentRunner.ts`, `hideFromActivity` и инструкции в `PromptProviders.ts`

**Files:**
- Modify: `src/main/agent/core/AgentRunner.ts` (around lines 80-110, 410-436, 480-615, 645-765)
- Modify: `src/main/agent/core/PromptProviders.ts:84-112`
- Test: `tests/stage-message-tool.test.cjs`

**Interfaces:**
- Consumes: `StageControlPayload` (`data.stageControl`) and `ToolExecutionPolicy.hideFromActivity` from Task 1.
- Produces: Emitted `stage_start` / `stage_rewrite` events from `AgentRunner.run` and hidden `tool_*` events for `hideFromActivity: true` tools.

- [ ] **Step 1: Add failing integration tests for `AgentRunner` stage lifecycle and `hideFromActivity` to `tests/stage-message-tool.test.cjs`**

Append tests to `tests/stage-message-tool.test.cjs`:
```js
test('AgentRunner emits stage_start/stage_rewrite cleanly, hides stage_message from tool events, auto-closes dangling stage, and emits non-streamed final token', async () => {
  const { runAgent } = load('src/main/agent/index.ts')
  const originalFetch = global.fetch
  let step = 0
  const capturedBodies = []
  global.fetch = async (_url, init) => {
    step++
    capturedBodies.push(JSON.parse(init.body))
    if (step === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 's1', type: 'function', function: { name: 'stage_message', arguments: JSON.stringify({ action: 'start', message: 'Изучаю входные настройки.' }) } }]
          }
        }]
      })
    }
    if (step === 2) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 's2', type: 'function', function: { name: 'stage_message', arguments: JSON.stringify({ action: 'start', previous_result: 'Настройки изучены.', message: 'Собираю итоговый отчёт.' }) } }]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Финальный ответ пользователю.' } }] })
  }

  const events = []
  try {
    await runAgent('zipply', [{ role: 'user', content: 'Проверь настройки' }], { model: 'test', stream: false }, e => events.push(e))
  } finally {
    global.fetch = originalFetch
  }

  assert.equal(events.some(e => e.type === 'tool_start' || e.type === 'tool_result' || e.type === 'tool_call_stream'), false)
  const stageEvents = events.filter(e => e.type === 'stage_start' || e.type === 'stage_rewrite')
  assert.deepEqual(stageEvents.map(({ type, stageId, message, state }) => ({ type, stageId, message, state })), [
    { type: 'stage_start', stageId: stageEvents[0].stageId, message: 'Изучаю входные настройки.', state: undefined },
    { type: 'stage_rewrite', stageId: stageEvents[0].stageId, message: 'Настройки изучены.', state: 'done' },
    { type: 'stage_start', stageId: stageEvents[1].stageId, message: 'Собираю итоговый отчёт.', state: undefined },
    { type: 'stage_rewrite', stageId: stageEvents[1].stageId, message: undefined, state: 'done' }
  ])

  const tokenText = events.filter(e => e.type === 'token').map(e => e.content).join('')
  assert.equal(tokenText, 'Финальный ответ пользователю.')
  assert.equal(events.some(e => e.type === 'done'), true)
  // LLM message history still preserves stage_message tool calls across rounds
  assert.equal(capturedBodies[1].messages.some(m => m.role === 'tool' && m.name === 'stage_message'), true)
})

test('AgentRunner finish without open stage creates completed stage cleanly', async () => {
  const { runAgent } = load('src/main/agent/index.ts')
  const originalFetch = global.fetch
  let step = 0
  global.fetch = async () => {
    step++
    if (step === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 'f1', type: 'function', function: { name: 'stage_message', arguments: JSON.stringify({ action: 'finish', message: 'Проверка завершена.' }) } }]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Всё готово.' } }] })
  }
  const events = []
  try {
    await runAgent('zipply', [{ role: 'user', content: 'Быстрая проверка' }], { model: 'test', stream: false }, e => events.push(e))
  } finally {
    global.fetch = originalFetch
  }
  const stageEvents = events.filter(e => e.type === 'stage_start' || e.type === 'stage_rewrite')
  assert.equal(stageEvents.length, 2)
  assert.equal(stageEvents[0].type, 'stage_start')
  assert.equal(stageEvents[1].type, 'stage_rewrite')
  assert.equal(stageEvents[1].state, 'done')
  assert.equal(stageEvents[1].message, 'Проверка завершена.')
})
```

- [ ] **Step 2: Run test to verify the new integration tests fail**

Run: `node --test tests/stage-message-tool.test.cjs`
Expected: FAIL (`tool_start` leaked, zero `stage_start`/`stage_rewrite`, empty `tokenText` under `stream: false`).

- [ ] **Step 3: Implement stage-state tracking, hidden call suppression, and non-streamed token emission in `AgentRunner.ts` + prompt update in `PromptProviders.ts`**

In `src/main/agent/core/AgentRunner.ts`:
1. Maintain stage tracking near `iteration`:
```ts
    let activeStage: { id: string; text: string } | null = null
    let stageSeq = 0
    const closeActiveStage = (overrideMessage?: string, emitRoundId?: string): void => {
      if (!activeStage) return
      safeEmit({
        type: 'stage_rewrite',
        stageId: activeStage.id,
        ...(overrideMessage ? { message: overrideMessage } : {}),
        state: 'done',
        ...(emitRoundId ? { roundId: emitRoundId } : {})
      })
      activeStage = null
    }
    const applyStageControl = (control: { action: 'start' | 'finish'; message: string; previousResult?: string }, emitRoundId: string): void => {
      if (control.action === 'start') {
        closeActiveStage(control.previousResult, emitRoundId)
        const stageId = `${agentRunId}:stage_${++stageSeq}`
        activeStage = { id: stageId, text: control.message }
        safeEmit({ type: 'stage_start', stageId, message: control.message, roundId: emitRoundId })
        return
      }
      if (activeStage) {
        closeActiveStage(control.message, emitRoundId)
      } else {
        const stageId = `${agentRunId}:stage_${++stageSeq}`
        safeEmit({ type: 'stage_start', stageId, message: control.message, roundId: emitRoundId })
        safeEmit({ type: 'stage_rewrite', stageId, message: control.message, state: 'done', roundId: emitRoundId })
      }
    }
```
2. Inside `finish(...)`: call `closeActiveStage()` at the top before building summary & emitting `done`/`error`.
3. In streaming `onToolCall` callback (`line 413`):
```ts
            const streamPolicy = agent.getHandler(name)?.getExecutionPolicy()
            if (!streamPolicy?.hideFromActivity) {
              safeEmit({ type: 'tool_call_stream', callId: uiId, toolName: name, argsDelta, roundId })
            }
```
4. When finalizing non-tool response (`!response.toolCalls?.length`, before line 585):
   - Call `closeActiveStage(undefined, roundId)` before emitting final `token`/`done`.
   - If `!streamed && response.content`, emit `safeEmit({ type: 'token', content: response.content, roundId })` BEFORE emitting `finalNote`!
5. Inside tool round (`response.toolCalls?.length`):
   - Compute `hiddenCalls = new Set<string>(response.toolCalls.filter(call => agent.getHandler(call.name)?.getExecutionPolicy()?.hideFromActivity).map(c => c.id))`.
   - In `emitToolEvent`: still record `failures`, `toolResults`, `trackFileChanges`, and forward to `onEvent` ONLY when `!('callId' in event && hiddenCalls.has(event.callId))`. Also suppress `deferredForRules` UI emissions when `hiddenCalls.has(call.id)`.
   - Exclude `hiddenCalls` from `resultsThisRound`, `toolResultCount`, `toolErrorCount`, and treat `hasStageControl` as progress (`silentToolRounds = 0`).
   - Inside `for (const call of response.toolCalls)`: check `(resultEvent?.data as { stageControl?: ... } | undefined)?.stageControl` and call `applyStageControl(stageControl, roundId)` (and also ignore `hiddenCalls` in repeated-failure / verification checks!).

Update `OutputStyleProvider` in `src/main/agent/core/PromptProviders.ts`:
```ts
export const OutputStyleProvider: PromptSectionProvider = {
  id: 'output_style',
  isStatic: true,
  tier: 'global_static',
  render(): string {
    return `<output_style>
Пиши простыми фразами, конкретно и без вступлений. Используй технические термины, когда они нужны для точности. Не пересказывай внутренние размышления.

<progress_updates>
- Для сообщений о ходе работы, оповещений, начале нового этапа или переходе между шагами используй инструмент stage_message:
  - Сначала вызови stage_message с action="start" и кратким описанием того, что сейчас будет выполняться (1 короткое предложение, до 12–15 слов).
  - Когда этап закончен, перепиши его итогом через stage_message с action="finish" и новым текстом результата (либо передай previous_result при открытии следующего этапа через action="start").
- Не дублируй текст stage_message обычным текстом ответа в том же раунде.
- На простой прямой вопрос, который не требует поэтапной работы или уведомлений о процессе, отвечай сразу обычным текстом без stage_message.
</progress_updates>

<final_answer>
- Итоговый ответ пользователю пиши обычным текстом (потоком) в самом конце без вызова stage_message.
- Начни сразу с ответа или результата. После работы с проектом укажи, что изменилось и какие проверки прошли. Отвечай так, чтобы итог был понятен без промежуточных карточек этапов.
- Подбирай объём под запрос. Указывай значимые файлы и строки (\`path/file.ts:42\`), а для веб-источников давай ссылки рядом с утверждениями.
</final_answer>
</output_style>`
  }
}
```

- [ ] **Step 4: Run tests to verify Task 2 passes**

Run: `node --test tests/stage-message-tool.test.cjs` and full `npm test`
Expected: PASS (`stage-message-tool.test.cjs` + all unit tests pass with 0 failures).

---

### Task 3: Общие примитивы ленты (`chat-timeline.ts`), стили пустого этапа (`chat.css`) и рефакторинг `chat-demo.ts`

**Files:**
- Create: `src/renderer/src/chat-timeline.ts`
- Modify: `src/renderer/src/assets/chat.css:210-325`
- Modify: `src/renderer/src/chat-demo.ts:1-263`

**Interfaces:**
- Produces in `src/renderer/src/chat-timeline.ts`:
  - `createChatTurnContainer(list: Element, userText: string): { turn: HTMLElement; addUserMessage: (text: string) => void }`
  - `appendAssistantBubble(turn: HTMLElement, text: string, timestamp?: Date): void`
  - `createStageView(title: string, state: 'working' | 'done', timestamp?: Date): StageView` (with `rewrite(nextText: string | undefined, nextState: 'working' | 'done', timestamp?: Date): Promise<void>`, `addAction(...)`)
  - `createReplyStream(turn: HTMLElement, initialText?: string): { appendToken: (chunk: string) => void; finish: () => void; removeIfEmpty: () => void; hasContent: () => boolean }`
  - `syncAllAdjacentTimes` / `appendChatEntry`, `createTime`, `setTime`, `syncAdjacentTimes`

- [ ] **Step 1: Inspect and hide chevron/pointer cursor for stage cards without inner `.activity-action` in `src/renderer/src/assets/chat.css`**

In `src/renderer/src/assets/chat.css`:
```css
.activity-card:not(:has(.activity-action)) .activity-toggle {
  cursor: default;
}

.activity-card:not(:has(.activity-action)) .activity-chevron {
  display: none;
}
```

- [ ] **Step 2: Create `src/renderer/src/chat-timeline.ts` extracting shared DOM + `ResizeObserver` + `createStageView` + `createReplyStream` primitives**

Ensure `createStageView` starts `expanded = false`, toggles expansion ONLY when `actions.childElementCount > 0`, exposes `rewrite(nextText, nextState, nextDate)` using `message.rewrite(...)` smoothly updating `card.dataset.state`, removing `.activity-status`, updating `stamp`, and `syncAdjacentTimes(entry, stamp)`. Ensure `createReplyStream` isolates its `ResizeObserver` cleanup identically to `chat-demo.ts`.

- [ ] **Step 3: Refactor `src/renderer/src/chat-demo.ts` to import from `chat-timeline.ts` without behavior changes**

- [ ] **Step 4: Build & run all existing E2E tests (`npm run test:e2e`)**

Run: `$env:Path = ($env:Path -split ';' | Where-Object { $_ } | Select-Object -Unique) -join ';'; npm run test:e2e`
Expected: `23/23` PASS with zero regressions.

---

### Task 4: Живой контроллер чата (`chat-live.ts`), подключение в `composer.ts` & `chat-sessions.ts`, документация и E2E-тесты

**Files:**
- Create: `src/renderer/src/chat-live.ts`
- Modify: `src/renderer/src/chat-sessions.ts`
- Modify: `src/renderer/src/composer.ts`
- Modify: `DESIGN.md`
- Modify: `tests/e2e/demo-renderer.test.cjs`

**Interfaces:**
- Consumes: `window.api.agent`, `chat-timeline.ts`, `settingsService` (`loadSettings`, `toChatConfig`)
- Produces: `startLiveTurn(options)` in `src/renderer/src/chat-live.ts` returning `{ addToWork: (text: string) => void; cancel: () => void; finished: Promise<void> }`

- [ ] **Step 1: Add failing E2E tests to `tests/e2e/demo-renderer.test.cjs` for live stage messages, rewriting, streaming, steer, and error state**

Add 2 tests using `page.addInitScript` mocking `window.api.agent` (simulating Electron preload bridge):
1. `live chat renders stage_message start -> rewrite with hidden tool events, streams final answer, and supports steer`
   - Asserts clicking card with 0 inner actions does NOT expand it and `.activity-chevron` is hidden;
   - Asserts `stage_start` renders card in `'В работе'`, `stage_rewrite` smoothly rewrites text to outcome and sets `data-state="done"`, `tool_start`/`tool_result` for `stage_message` are not shown;
   - Asserts second `stage_start` opens below first, `token` chunks stream into `.chat-reply-stream`, `done` clears active turn;
   - Asserts subsequent send during work calls `window.api.agent.steer(...)`.
2. `live chat displays router error cleanly and closes any working stage card`
   - Simulates `stage_start` then `error` (`'Укажите API-ключ роутера в настройках.'`) -> asserts card state switches to `'done'` and error text renders cleanly.

- [ ] **Step 2: Run E2E test to confirm it fails before implementing `chat-live.ts`**

Run: `$env:Path = ($env:Path -split ';' | Where-Object { $_ } | Select-Object -Unique) -join ';'; npm run build && node --test tests/e2e/demo-renderer.test.cjs`
Expected: New tests FAIL because `composer.ts` only calls `addDemoTurn`.

- [ ] **Step 3: Implement `src/renderer/src/chat-live.ts` and integrate in `chat-sessions.ts` and `composer.ts`**

Implement `startLiveTurn` handling `stage_start`, `stage_rewrite`, `token`, `round_end`, `history`, `done`, `error`, `steer` (`addToWork`), and `cancel()` (`window.api.agent.cancel` + listener cleanup in `finally`).
Update `chat-sessions.ts`:
- Store `history: AgentHistoryMessage[]` on each session (`DemoChatSession`);
- `setActiveTurn` supports any `{ addToWork: (text: string) => void; cancel?: () => void; finished: Promise<void> }`;
- `removeChat` calls `chat.activeTurn?.cancel?.()` and `window.api?.agent?.discardSession?.(chat.id)`.
Update `composer.ts`:
- Detect `const hasLiveAgent = typeof window.api?.agent?.chat === 'function'`;
- When `hasLiveAgent`: run `startLiveTurn` with `chat.history`, `toChatConfig(loadSettings())`, `sessionId: chat.id`, updating `chat.history` as `history` events arrive; otherwise run `addDemoTurn`.

- [ ] **Step 4: Update `DESIGN.md` to describe the `stage_message` workflow & live Electron chat**

- [ ] **Step 5: Run full verification suite (`typecheck`, `build`, `npm test`, `npm run test:e2e`) and visually inspect Playwright screenshots of live stage rewrite + streamed reply**

Run:
`$env:Path = ($env:Path -split ';' | Where-Object { $_ } | Select-Object -Unique) -join ';'; npm test`
`$env:Path = ($env:Path -split ';' | Where-Object { $_ } | Select-Object -Unique) -join ';'; npm run test:e2e`
Expected: All unit tests and all Playwright E2E tests pass 100%, 0 skipped, 0 typecheck errors.
