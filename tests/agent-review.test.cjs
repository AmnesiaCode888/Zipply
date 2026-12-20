
// Scripted model, real tools and disposable workspaces.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const root = path.resolve(__dirname, '..')
const projectRequire = Module.createRequire(path.join(root, 'package.json'))
const file = path.join(root, 'agent-review-bundle.cjs')
const mod = new Module(file, module)
mod.filename = file
mod.paths = projectRequire.resolve.paths('esbuild')
const imports = ['index', 'tools/TerminalTool', 'tools/VerifyTool', 'tools/WorkspaceDiffTool', 'services/TerminalSessionManager',
  'core/VisualContext', 'core/workspaceChangeIntent', 'core/VerificationEvidence', '../services/changes/WorkspaceChangesService',
  '../services/AgentRunService', '../ipc/AgentInteractionBroker']
const output = projectRequire('esbuild').buildSync({
  stdin: { contents: imports.map(f => 'export * from "./src/main/agent/' + f + '.ts"').join('\n'), resolveDir: root },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false
})
mod._compile(output.outputFiles[0].text, file)
const { AgentRunner, ZipplyAgent, ChatService, ToolExecutor, Blackboard,
  TerminalTool, VerifyTool, TerminalSessionManager, visualPrompt, requestsWorkspaceChange, WorkspaceDiffTool, WorkspaceChangesService } = mod.exports

async function fixture(t) {
  const temp = path.resolve(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(temp, 'zipply-agent-review-'))
  const agent = new ZipplyAgent()
  const board = new Blackboard()
  board.setArtifact('config', { workspacePath: dir, accessMode: 'automatic' })
  board.setTaskState({ goal: 'Пример', constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '' })
  const cache = new Map()
  const originalChat = ChatService.chat
  t.after(async () => {
    ChatService.chat = originalChat
    assert.equal(path.dirname(dir), temp)
    assert.match(path.basename(dir), /^zipply-agent-review-/)
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const write = (name, body) => fs.writeFile(path.join(dir, name), body)
  async function tool(name, args) {
    const messages = []
    const calls = [{ name, argumentsJson: JSON.stringify(args), id: 'tool' }]
    let result
    await ToolExecutor.executeCalls(agent, calls, messages, board, event => {
      if (event.type === 'tool_result') result = event
    }, undefined, cache)
    return { ...result, text: messages[0].content }
  }
  async function run(goal, next, options = {}) {
    const requests = [], results = []
    let summary, history
    ChatService.chat = async (_config, messages, tools) => {
      const turn = requests.push(structuredClone({ messages, tools }))
      const call = await next(turn, results)
      if (!call) return { content: 'Ответ.' }
      return { content: '', toolCalls: [call].flat().map(({ toolName = 'terminal', ...args }, i) => ({
        id: 'call-' + turn + '-' + i, name: toolName, argumentsJson: JSON.stringify(args)
      })) }
    }
    await AgentRunner.run(agent, [{ role: 'user', content: goal }], {
      workspacePath: dir, model: 'test', accessMode: 'automatic', runLimits: { rounds: 12 }, ...options
    }, event => {
      if (event.type === 'history') history = event.messages
      if (event.type === 'run_summary') summary = event.summary
      if (event.type === 'tool_result') results.push(event)
    })
    assert.equal(summary?.reason, 'completed', summary?.message)
    return { requests, results, summary, history }
  }
  return { dir, agent, run, tool, write, board }
}

test('A runnable terminal must be described as available', async t => {
  const { run, agent } = await fixture(t)
  agent.removeTool('verify')
  const { requests: [request] } = await run('Проверь проект', () => null)
  const terminal = request.tools.find(d => d.function.name === 'terminal')
  assert.ok(terminal.function.parameters.properties.action.enum.includes('run'))
  assert.match(request.messages[0].content, /Run the narrowest relevant check/)
  assert.doesNotMatch(request.messages[0].content, /You have no terminal|via verify/)
})

test('No workspace edit reminder for a correction to a chat answer', async t => {
  const { run } = await fixture(t)
  const { requests } = await run('Исправь текст в прошлом ответе', () => null)
  const reminder = requests.slice(1).flatMap(r => r.messages)
    .find(m => m.name === 'zipply_system_reminder' && /изменения файлов/.test(m.content))
  assert.equal(reminder?.content, undefined)
})

test('Polling a server and comparing version numbers do not require a visual', () => {
  const prompts = ['Почему не работает опрос сервера?', 'Сравни React 18 и React 19']
  assert.deepEqual(prompts.filter(q => visualPrompt(q)), [])
})

test('A long line anchor works for an unchanged file', async t => {
  const { tool, write } = await fixture(t)
  const file = 'sample.txt'
  await write(file, 'a'.repeat(2200) + '\nend')
  const read = await tool('read_file', { path: file, limit: 1 })
  const anchor = read.text.match(/\d+#\w\w/)[0]
  const fragment = await tool('read_file', { path: file, offset: 1, column: 2001, char_limit: 99 })
  assert.equal(fragment.data.nextColumn, 2100)
  assert.ok(fragment.text.includes(anchor + '|' + 'a'.repeat(99)))
  const edit = await tool('edit_file', {
    path: file, anchor_edits: [{ start_anchor: anchor, mode: 'insert_after', new_string: 'ok' }]
  })
  assert.equal(Boolean(edit.error), false, edit.text.slice(0, 110))
})

test('Paginating grep_files exposes every matching line exactly once', async t => {
  const { tool, write } = await fixture(t)
  for (let i = 1; i <= 5; i++) {
    await write('grep' + i + '.ts', Array.from({ length: 20 }, (_, j) =>
      '// needle ' + i + '-' + j + ' ' + 'x'.repeat(390)).join('\n'))
  }
  const lines = []
  let offset = 0
  for (let page = 0; page < 10; page++) {
    const result = await tool('grep_files', { pattern: 'needle', glob: 'grep*.ts', max_results: 80, offset })
    lines.push(...(result.text.match(/needle \d+-\d+/g) || []))
    if (result.data.nextOffset === undefined) break
    assert.ok(result.data.nextOffset > offset, 'No cursor progress')
    offset = result.data.nextOffset
  }
  assert.equal(new Set(lines).size, 100)
  assert.equal(lines.length, 100)
})

test('Directory grep notices a change inside an existing file', async t => {
  const { tool, write } = await fixture(t)
  const args = { pattern: 'BEACON_42', path: '.' }
  await write('a.ts', '// empty')
  assert.equal((await tool('grep_files', args)).data.totalMatches, 0)
  await write('a.ts', '// BEACON_42')
  assert.equal((await tool('grep_files', args)).data.totalMatches, 1)
})

for (const mode of ['foreground', 'background', 'reuse-after-failure']) {
  test('Terminal verification tracks the command itself — ' + mode, async t => {
    const { dir, agent, run, write } = await fixture(t)
    const shouldFail = mode === 'reuse-after-failure'
    const command = 'node --test example.test.cjs'
    await write('example.test.cjs',
      "require('node:test')('example', async () => { await new Promise(r=>setTimeout(r,200)); " +
      (shouldFail ? "throw new Error('expected failure')" : '') + ' })')
    const manager = new TerminalSessionManager({ forceSpawnFallback: true })
    const owner = { senderId: 7, sessionId: 'audit', workspace: dir }
    agent.addTool(new TerminalTool(manager))
    try {
      const { results, summary } = await run('Проверь тест', async (turn, history) => {
        if (turn === 1) return { action: 'run', command, background: mode === 'background', yield_ms: shouldFail ? 10 : 5000 }
        if (mode === 'foreground') return null
        const id = history[0].data.terminalSessionId
        if (turn === 2) await delay(1200)
        if (shouldFail && history.some(e => e.result.includes('not ok 1'))) {
          if (history.at(-1).result.includes('done')) return null
          await delay(200)
          return { action: 'run', id, command: 'echo done' }
        }
        if (!shouldFail && history.at(-1).data.exitCode === 0) return null
        if (turn > 8) return null
        return { action: 'read', id, wait_ms: 500 }
      }, { accessMode: 'unrestricted', processOwner: owner })
      assert.ok(results.some(e => e.result.includes(shouldFail ? 'not ok 1' : 'ok 1')), 'Test did not finish')
      if (shouldFail) assert.match(results.at(-1).result, /done/)
      const check = summary.checks.find(c => c.command === command)
      assert.equal(check?.passed, !shouldFail, JSON.stringify({ status: summary.verificationStatus, check }))
    } finally {
      await manager.stopSession(owner.senderId, owner.sessionId)
    }
  })
}

test('Intent distinguishes corrections in chat and constraints on project edits', () => {
  assert.equal(requestsWorkspaceChange('Исправь баг и не меняй публичный API'), true)
  assert.equal(requestsWorkspaceChange('Fix the typo in your previous answer'), false)
  assert.equal(requestsWorkspaceChange('Поправь код из твоего ответа'), false)
  assert.equal(requestsWorkspaceChange('Просто проверь проект, без изменений'), false)
  assert.ok(visualPrompt('Построй график роста выручки по годам'))
})

test('code_intel returns real TS locations and rename previews never write', async t => {
  const { dir, write, tool } = await fixture(t)
  const content = 'export const value = 2\nexport const x: string = value\n'
  await write('a.ts', content)
  await write('b.ts', 'export const value = 42\nexport const other = value\n')
  const inspect = action => tool('code_intel', { action, path: 'a.ts', line: 2, column: 26 })
  assert.match((await inspect('symbols')).text, /value/)
  assert.match((await inspect('definition')).text, /a\.ts:1:14/)
  const refs = await inspect('references')
  assert.equal(refs.data.count, 2)
  assert.match(refs.text, /export const value = 2/)
  assert.doesNotMatch(refs.text, /b\.ts:/)
  assert.match((await inspect('diagnostics')).text, /2322/)
  const preview = await inspect('rename_preview')
  assert.equal(preview.data.count, 2)
  assert.match(preview.text, /length=5/)
  assert.equal(await fs.readFile(path.join(dir, 'a.ts'), 'utf8'), content)
})

test('workspace_diff compares real chat baseline and pages patches without losing lines', async t => {
  const { dir, agent, board, tool } = await fixture(t)
  const root = path.join(dir, 'project')
  await fs.mkdir(root)
  const file = path.join(root, 'a.ts')
  await fs.writeFile(file, 'before\n')
  const changes = new WorkspaceChangesService(path.join(dir, 'data'))
  await changes.ensureSessionBaseline('chat', root)
  await changes.capturePreEdit('chat', root, file, 'agent')
  await fs.writeFile(file, Array.from({ length: 205 }, (_, i) => 'row' + i).join('\n') + '\n')
  board.setArtifact('config', { workspacePath: root, accessMode: 'automatic' })
  board.setArtifact('mutatedPaths', new Set([file]))
  agent.addTool(new WorkspaceDiffTool(changes, 'chat', root))
  const list = await tool('workspace_diff', {})
  assert.match(list.text, /session .*a\.ts.*edited this run/)
  const args = { scope: 'session', path: 'a.ts' }
  const first = await tool('workspace_diff', args)
  assert.match(first.text, /-before/)
  assert.ok(first.data.nextOffset > 0)
  const last = await tool('workspace_diff', { ...args, offset: first.data.nextOffset })
  assert.equal(last.data.nextOffset, undefined)
  assert.equal((first.text + last.text).match(/\+row\d+/g).length, 205)
})

test('load_skill discovers project skills and returns the requested page', async t => {
  const { dir, tool } = await fixture(t)
  const name = 'zipply-temporary-test'
  const folder = path.join(dir, '.agents', 'skills', name)
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, 'SKILL.md'), '---\ndescription: Локальный тест\n---\n' + 'x'.repeat(12200) + 'END')
  let list = await tool('load_skill', {})
  while (!list.text.includes(name) && list.data.nextOffset) list = await tool('load_skill', { offset: list.data.nextOffset })
  assert.match(list.text, /zipply-temporary-test \[project\] Локальный тест/)
  const first = await tool('load_skill', { name })
  assert.doesNotMatch(first.text, /END/)
  assert.equal(first.data.nextOffset, 12000)
  const last = await tool('load_skill', { name, offset: first.data.nextOffset })
  assert.match(last.text, /END/)
  assert.equal(last.data.nextOffset, undefined)
})

test('Plan mode limits tools, keeps a checkpoint and never demands writes', async t => {
  const { run, tool } = await fixture(t)
  const step = { text: 'Прочитать файл', status: 'in_progress' }
  assert.ok((await tool('update_plan', { steps: [step, step] })).error)
  const steps = [{ ...step, status: 'pending' }]
  let checkpoint
  const { requests, results, summary } = await run('Исправь ошибку', n => n === 1 ? { toolName: 'update_plan', steps } : null,
    { planMode: true, onRunCheckpoint: async cp => { checkpoint = cp } })
  assert.deepEqual(results[0].data.plan, steps)
  assert.deepEqual(checkpoint.taskState.plan, steps)
  assert.equal(checkpoint.taskState.planMode, true)
  assert.equal(requests.length, 2)
  const defs = new Map(requests[0].tools.map(t => [t.function.name, t.function.parameters.properties]))
  assert.equal(defs.has('edit_file'), false)
  assert.deepEqual(defs.get('terminal').action.enum, ['read', 'list'])
  assert.deepEqual(defs.get('verify').action.enum, ['status'])
  assert.equal(defs.get('update_plan').checks, undefined)
  assert.match(JSON.stringify(requests[0].messages), /<planning_mode>/)
  assert.doesNotMatch(requests[0].messages[0].content, /context_search|workspace_diff|via verify/)
  assert.equal(summary.verificationStatus, 'unverified')
})

test('Only a passing retry in the same directory clears a failed check', () => {
  const { VerificationTracker, isVerificationCommand } = mod.exports
  assert.equal(isVerificationCommand('npm test; npm run build'), false)
  const tracker = new VerificationTracker()
  const record = (command, passed, commandCwd = root) => tracker.recordAttempt({
    toolName: 'verify', sourceCallId: command, command, commandCwd, passed,
    workspaceScope: { root, paths: [] }, scopeHash: 'unchanged', result: String(passed)
  })
  record('npm test', false)
  record('npm run build', true)
  record('npm test', true, path.join(root, 'other'))
  assert.equal(tracker.computeStatus(), 'failed')
  record('npm test', true)
  assert.equal(tracker.computeStatus(), 'verified')
  assert.equal(tracker.toRunChecks().length, 4)
})

test('verify status sees checks in the same round and becomes stale after an edit', async t => {
  const { dir, agent, run, write } = await fixture(t)
  const command = 'node --test example.test.cjs'
  await write('example.test.cjs', "require('node:test')('ok', () => {})")
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  const terminal = new TerminalTool(manager)
  agent.addTool(terminal)
  agent.addTool(new VerifyTool(terminal))
  const owner = { senderId: 7, sessionId: 'verify', workspace: dir }
  const status = { toolName: 'verify', action: 'status' }
  try {
    const { results, summary, history } = await run('Проверь проект', n => {
      if (n === 1) return [
        { toolName: 'update_plan', steps: [{ text: 'Проверить', status: 'completed' }], checks: [command] },
        status, { toolName: 'verify', command }, status
      ]
      if (n === 2) return [{ toolName: 'write_file', path: 'next.ts', content: 'export const answer = 42' }, status]
      return null
    }, { accessMode: 'unrestricted', processOwner: owner })
    assert.deepEqual(results.filter(r => r.data?.checkStatus).map(r => r.data.checkStatus),
      ['unverified', 'verified', 'unverified'], results.map(r => r.result).join('\n'))
    assert.equal(summary.checks.length, 1)
    assert.equal(summary.checks[0].stale, true)
    assert.deepEqual(summary.filesTouched, ['next.ts'])
    assert.equal(history.some(m => m.role === 'user' && !m.name), false)
    assert.equal(history.filter(m => m.role === 'tool').length, 6)
  } finally { await manager.stopSession(owner.senderId, owner.sessionId) }
})

test('A check that exits between tool calls survives reuse without an explicit read', async t => {
  const { dir, agent, run, write } = await fixture(t)
  await write('failed.test.cjs', "require('node:test')('failure', () => { throw Error('failed') })")
  const command = 'node --test failed.test.cjs'
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 7, sessionId: 'without-read', workspace: dir }
  agent.addTool(new TerminalTool(manager))
  try {
    const { summary, results } = await run('Проверь тест', async (turn, history) => {
      if (turn === 1) return { action: 'run', command, yield_ms: 0 }
      if (turn !== 2) return null
      const { terminalSessionId, commandId } = history[0].data
      for (let i = 0; i < 100 && manager.getCommandExitCode(owner, terminalSessionId, commandId) === undefined; i++) {
        await delay(100)
      }
      return { action: 'run', id: terminalSessionId, command: 'echo done' }
    }, { accessMode: 'unrestricted', processOwner: owner })
    assert.match(results[1].result, /done/)
    assert.equal(summary.verificationStatus, 'failed')
    assert.equal(summary.checks.length, 1)
    assert.equal(summary.checks[0].command, command)
    assert.equal(summary.checks[0].passed, false)
  } finally { await manager.stopSession(owner.senderId, owner.sessionId) }
})

test('Desktop run registers five tools and saves the outcome and relative paths in project memory', async t => {
  const { dir } = await fixture(t)
  const { AgentRunService, AgentInteractionBroker } = mod.exports
  const workspacePath = path.join(dir, 'workspace')
  await fs.mkdir(workspacePath)
  const changes = new WorkspaceChangesService(path.join(dir, 'data'))
  await changes.ensureSessionBaseline('chat', workspacePath)
  let memory
  const context = {
    getSettings: () => ({ enabled: true }), ensureIndexed: async () => {}, getStatus: async () => ({ state: 'ready' }),
    recordSessionEvent: async (...args) => { memory = args }
  }
  const service = new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({ model: 'test' }) },
    undefined, changes, undefined, undefined, context)
  const events = []
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send: (_, e) => events.push(e) }
  let tools
  let calls = 0
  ChatService.chat = async (_config, _messages, defs) => {
    tools = defs.map(t => t.function.name)
    if (++calls === 1) return { content: '', toolCalls: [{ id: 'a', name: 'write_file',
      argumentsJson: JSON.stringify({ path: 'report.txt', content: 'ok' }) }] }
    return { content: 'Записал отчёт в report.txt.' }
  }
  await service.execute(sender, { sessionId: 'chat', requestId: 'req', history: [{ role: 'user', content: 'Создай report.txt' }],
    settings: { accessMode: 'unrestricted', workspacePath } })
  assert.ok(events.some(e => e.type === 'done'), JSON.stringify(events.filter(e => e.type === 'error')))
  for (const name of ['verify', 'workspace_diff', 'load_skill', 'code_intel', 'update_plan']) assert.ok(tools.includes(name), name)
  assert.equal(memory[2], 1)
  assert.match(memory[3], /Записал отчёт/)
  assert.match(memory[3], /unverified/)
  assert.deepEqual(memory[4], ['report.txt'])
})
