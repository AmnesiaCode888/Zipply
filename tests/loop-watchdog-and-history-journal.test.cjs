const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const filename = path.resolve(file)
  const built = buildSync({
    entryPoints: [filename],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    logLevel: 'silent'
  })
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, filename)
  return mod.exports
}

test('LoopWatchdog tracks passive empty polls, warns at 12, stops at 24, and resets on activity', () => {
  const { LoopWatchdog } = load('src/main/agent/core/LoopWatchdog.ts')
  const watchdog = new LoopWatchdog()

  for (let i = 1; i <= 11; i++) {
    const decision = watchdog.observeStep({
      toolName: 'process_poll',
      fingerprint: 'process_poll:{}',
      resultText: '',
      failed: false,
      isPassiveRunningPoll: true
    })
    assert.deepEqual(decision, { reminders: [], stopForNoProgress: false })
  }

  const warn = watchdog.observeStep({
    toolName: 'process_poll',
    fingerprint: 'process_poll:{}',
    resultText: '',
    failed: false,
    isPassiveRunningPoll: true
  })
  assert.equal(warn.reminders.length, 1)
  assert.match(warn.reminders[0], /Фоновый процесс долго не выводит новых строк/)
  assert.equal(warn.stopForNoProgress, false)

  // Reset on non-passive step
  watchdog.observeStep({
    toolName: 'read_file',
    fingerprint: 'read_file:{"path":"a.txt"}',
    resultText: 'hello',
    failed: false,
    isPassiveRunningPoll: false
  })

  for (let i = 1; i <= 23; i++) {
    const decision = watchdog.observeStep({
      toolName: 'write_stdin',
      fingerprint: 'write_stdin:{}',
      resultText: '(нет нового вывода)',
      failed: false,
      isPassiveRunningPoll: true
    })
    assert.equal(decision.stopForNoProgress, false)
  }

  const stop = watchdog.observeStep({
    toolName: 'write_stdin',
    fingerprint: 'write_stdin:{}',
    resultText: '(нет нового вывода)',
    failed: false,
    isPassiveRunningPoll: true
  })
  assert.equal(stop.stopForNoProgress, true)
})

test('LoopWatchdog detects identical no-progress repeats and 2-step A->B->A->B oscillation', () => {
  const { LoopWatchdog } = load('src/main/agent/core/LoopWatchdog.ts')
  const watchdog = new LoopWatchdog()

  // Identical repeat: baseline -> 1st repeat -> 2nd repeat (warn) -> 3rd repeat (stop)
  assert.equal(watchdog.observeStep({ toolName: 'inspect', fingerprint: 'inspect:{}', resultText: 'same', failed: false, isPassiveRunningPoll: false }).reminders.length, 0)
  assert.equal(watchdog.observeStep({ toolName: 'inspect', fingerprint: 'inspect:{}', resultText: 'same', failed: false, isPassiveRunningPoll: false }).reminders.length, 0)
  const warnRepeat = watchdog.observeStep({ toolName: 'inspect', fingerprint: 'inspect:{}', resultText: 'same', failed: false, isPassiveRunningPoll: false })
  assert.equal(warnRepeat.reminders.length, 1)
  assert.match(warnRepeat.reminders[0], /Повтор инструмента не добавил новых результатов/)
  assert.equal(warnRepeat.stopForNoProgress, false)
  const stopRepeat = watchdog.observeStep({ toolName: 'inspect', fingerprint: 'inspect:{}', resultText: 'same', failed: false, isPassiveRunningPoll: false })
  assert.equal(stopRepeat.stopForNoProgress, true)

  // Oscillation A -> B -> A -> B (warn) -> A -> B (stop)
  const osc = new LoopWatchdog()
  const step = (name) => osc.observeStep({
    toolName: name,
    fingerprint: `${name}:{}`,
    resultText: `${name} ok`,
    failed: false,
    isPassiveRunningPoll: false
  })
  assert.equal(step('tool_a').reminders.length, 0)
  assert.equal(step('tool_b').reminders.length, 0)
  assert.equal(step('tool_a').reminders.length, 0)
  const oscWarn = step('tool_b')
  assert.equal(oscWarn.reminders.length, 1)
  assert.match(oscWarn.reminders[0], /циклическое чередование/)
  assert.equal(oscWarn.stopForNoProgress, false)
  const oscStop = step('tool_a')
  assert.equal(oscStop.stopForNoProgress, true)
})

test('LoopWatchdog breaks on 3 identical failures and unifies process/terminal verification tracking', () => {
  const { LoopWatchdog } = load('src/main/agent/core/LoopWatchdog.ts')
  const { VerificationTracker } = load('src/main/agent/core/VerificationEvidence.ts')

  const watchdog = new LoopWatchdog()
  assert.equal(watchdog.observeStep({ toolName: 'edit_file', fingerprint: 'edit_file:1', resultText: 'err', failed: true, isPassiveRunningPoll: false }).fatalError, undefined)
  const fail2 = watchdog.observeStep({ toolName: 'edit_file', fingerprint: 'edit_file:1', resultText: 'err', failed: true, isPassiveRunningPoll: false })
  assert.equal(fail2.reminders.length, 1)
  assert.match(fail2.reminders[0], /дважды завершился ошибкой/)
  assert.equal(fail2.fatalError, undefined)
  const fail3 = watchdog.observeStep({ toolName: 'edit_file', fingerprint: 'edit_file:1', resultText: 'err', failed: true, isPassiveRunningPoll: false })
  assert.match(fail3.fatalError, /трижды завершился ошибкой/)

  // Unified process + terminal verification tracking
  const tracker = new VerificationTracker()
  const cmdWatchdog = new LoopWatchdog()
  const wsScope = { root: '/repo', paths: [] }

  // Start background process
  const poll1Passive = cmdWatchdog.trackCommandVerification({
    callId: 'c1',
    toolName: 'process_start',
    parsedArgs: { command: 'npm test' },
    resultEvent: { type: 'tool_result', callId: 'c1', result: 'started', data: { id: 'p-1', status: 'running' } },
    startedCheck: { command: 'npm test', commandCwd: '/repo', scopeHash: 'h1', workspaceScope: wsScope },
    verification: tracker
  })
  assert.equal(poll1Passive, false)
  assert.equal(tracker.toRunChecks().length, 0)

  // Passive process_poll while running with empty output
  const poll2Passive = cmdWatchdog.trackCommandVerification({
    callId: 'c2',
    toolName: 'process_poll',
    parsedArgs: { process_id: 'p-1' },
    resultEvent: { type: 'tool_result', callId: 'c2', result: '', data: { id: 'p-1', status: 'running', output: '' } },
    startedCheck: undefined,
    verification: tracker
  })
  assert.equal(poll2Passive, true)

  // Process completes -> recorded once
  cmdWatchdog.trackCommandVerification({
    callId: 'c3',
    toolName: 'process_poll',
    parsedArgs: { process_id: 'p-1' },
    resultEvent: { type: 'tool_result', callId: 'c3', result: 'passed', data: { id: 'p-1', status: 'exited', exitCode: 0 } },
    startedCheck: undefined,
    verification: tracker
  })
  cmdWatchdog.trackCommandVerification({
    callId: 'c4',
    toolName: 'process_poll',
    parsedArgs: { process_id: 'p-1' },
    resultEvent: { type: 'tool_result', callId: 'c4', result: 'passed', data: { id: 'p-1', status: 'exited', exitCode: 0 } },
    startedCheck: undefined,
    verification: tracker
  })
  assert.equal(tracker.toRunChecks().length, 1)
  assert.equal(tracker.toRunChecks()[0].passed, true)

  // Same unified tracker handles exec_command + write_stdin without interfering with process IDs
  cmdWatchdog.trackCommandVerification({
    callId: 'c5',
    toolName: 'exec_command',
    parsedArgs: { cmd: 'npm run typecheck' },
    resultEvent: { type: 'tool_result', callId: 'c5', result: 'running', data: { terminalSessionId: 'p-1', status: 'running' } },
    startedCheck: { command: 'npm run typecheck', commandCwd: '/repo', scopeHash: 'h2', workspaceScope: wsScope },
    verification: tracker
  })
  const stdinPassive = cmdWatchdog.trackCommandVerification({
    callId: 'c6',
    toolName: 'write_stdin',
    parsedArgs: { session_id: 'p-1' },
    resultEvent: { type: 'tool_result', callId: 'c6', result: '(нет нового вывода)', data: { terminalSessionId: 'p-1', status: 'running' } },
    startedCheck: undefined,
    verification: tracker
  })
  assert.equal(stdinPassive, true)
  cmdWatchdog.trackCommandVerification({
    callId: 'c7',
    toolName: 'write_stdin',
    parsedArgs: { session_id: 'p-1' },
    resultEvent: { type: 'tool_result', callId: 'c7', result: 'ok', data: { terminalSessionId: 'p-1', status: 'exited', exitCode: 0 } },
    startedCheck: undefined,
    verification: tracker
  })
  assert.equal(tracker.toRunChecks().length, 2)
  assert.equal(tracker.toRunChecks()[1].command, 'npm run typecheck')
})

test('HistoryJournalHelper filters internal messages, checkpoints partial batches, and publishes snapshots', async () => {
  const { HistoryJournalHelper } = load('src/main/agent/core/HistoryJournalHelper.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')

  assert.equal(HistoryJournalHelper.isInternalContextMessage({ role: 'user', name: ContextCompactor.RUNTIME_CONTEXT_NAME, content: 'x' }), true)
  assert.equal(HistoryJournalHelper.isInternalContextMessage({ role: 'user', name: ContextCompactor.RESUME_CONTEXT_NAME, content: 'x' }), true)
  assert.equal(HistoryJournalHelper.isInternalContextMessage({ role: 'user', name: 'zipply_task_state_v1', content: 'x' }), true)
  assert.equal(HistoryJournalHelper.isInternalContextMessage({ role: 'user', content: 'hello' }), false)

  const taskState = { goal: 'Do work', constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '' }
  const board = new Blackboard()
  board.setTaskState(taskState, true)

  const messages = [
    { role: 'system', content: 'SYS' },
    { role: 'user', name: ContextCompactor.RUNTIME_CONTEXT_NAME, content: 'CTX' },
    { role: 'user', content: 'Turn 1' }
  ]
  const checkpoints = []
  const events = []
  const helper = new HistoryJournalHelper({
    messages,
    blackboard: board,
    initialTaskState: taskState,
    resumed: false,
    isChildRun: false,
    onRunCheckpoint: async (cp) => { checkpoints.push(cp) },
    emitEvent: (evt) => { events.push(evt) }
  })

  // Mid-batch checkpoint keeps only tool calls whose tool results already exist
  const batchStart = messages.length
  messages.push({
    role: 'assistant',
    content: 'Calling two tools',
    tool_calls: [
      { id: 't1', type: 'function', function: { name: 'a', arguments: '{}' } },
      { id: 't2', type: 'function', function: { name: 'b', arguments: '{}' } }
    ]
  })
  messages.push({ role: 'tool', tool_call_id: 't1', name: 'a', content: 'res1' })

  const partialCp = helper.checkpoint(undefined, batchStart)
  assert.equal(partialCp.history.length, 3)
  assert.equal(partialCp.history[1].tool_calls.length, 1)
  assert.equal(partialCp.history[1].tool_calls[0].id, 't1')
  assert.equal(partialCp.history[1].isProgressUpdate, true)

  messages.push({ role: 'tool', tool_call_id: 't2', name: 'b', content: 'res2' })
  await helper.publishHistory(['steer 1'])
  assert.equal(checkpoints.length, 1)
  assert.deepEqual(checkpoints[0].appliedSteers, ['steer 1'])
  assert.equal(events.at(-1).type, 'history')
  assert.equal(events.at(-1).messages.length, 3)

  // After compaction reset, historySinceStart emits zipply_context_snapshot + new tail
  messages.splice(0, messages.length, { role: 'system', content: 'SYS' }, { role: 'user', content: 'Compacted summary' })
  helper.resetAfterCompaction()
  messages.push({ role: 'assistant', content: 'Final answer' })
  const since = helper.historySinceStart()
  assert.equal(since[0].name, 'zipply_context_snapshot')
  assert.equal(since[1].content, 'Final answer')
})
