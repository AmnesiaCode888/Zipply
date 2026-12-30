const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const fs = require('node:fs/promises')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')

function load(file, mocks = {}) {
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
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request]
    return origLoad.call(this, request, parent, isMain)
  }
  try {
    mod._compile(result.outputFiles[0].text, mod.filename)
  } finally {
    Module._load = origLoad
  }
  return mod.exports
}

test('TerminalSessionManager.runInSession abort resets entry.busy so session recovers cleanly', async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 1, sessionId: 'abort-busy', workspace: process.cwd() }
  const windows = process.platform === 'win32'
  try {
    const started = await manager.openAiShell({
      owner,
      cwd: owner.workspace,
      shellPreference: windows ? 'cmd' : 'sh',
      sandbox: { profile: 'unrestricted', network: 'off', writableRoots: [] },
      yieldTimeMs: 600
    })

    const ac = new AbortController()
    const runPromise = manager.runInSession(
      owner,
      started.session.id,
      'node -e "setTimeout(() => console.log(\'done\'), 120)"',
      { yieldTimeMs: 5000 },
      ac.signal
    )
    setTimeout(() => ac.abort(), 30)
    await assert.rejects(runPromise, /отменена/i)

    await new Promise(resolve => setTimeout(resolve, 180))
    const next = await manager.runInSession(
      owner,
      started.session.id,
      'node -e "console.log(\'recovered\')"',
      { yieldTimeMs: 5000 }
    )
    assert.equal(next.commandExitCode, 0)
    assert.match(next.output, /recovered/)
  } finally {
    await manager.shutdown()
  }
})

test('AgentRunner catches pre-executed stage_message errors cleanly instead of crashing run', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { StageMessageTool } = load('src/main/agent/tools/StageMessageTool.ts')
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
            tool_calls: [{
              id: 's-throw',
              type: 'function',
              function: { name: 'stage_message', arguments: JSON.stringify({ action: 'start', message: 'Step 1' }) }
            }]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Done safely.' } }] })
  }

  const stageTool = new StageMessageTool()
  const throwingStageHandler = {
    name: stageTool.name,
    description: stageTool.description,
    parameters: stageTool.parameters,
    getExecutionPolicy: () => stageTool.getExecutionPolicy(),
    validate: (raw) => stageTool.validate(raw),
    execute: async () => {
      throw new Error('boom stage_message')
    }
  }
  const agent = {
    id: 'test-agent',
    name: 'Test',
    description: 'test',
    systemPrompt: 'sys',
    getTools: () => [stageTool],
    getHandler: (name) => name === 'stage_message' ? throwingStageHandler : undefined
  }
  const events = []
  try {
    await AgentRunner.run(agent, [{ role: 'user', content: 'Run stage' }], { model: 'test', stream: false }, e => events.push(e))
  } finally {
    global.fetch = originalFetch
  }

  assert.equal(events.some(e => e.type === 'done'), true)
  const toolMsg = capturedBodies[1].messages.find(m => m.role === 'tool' && m.tool_call_id === 's-throw')
  assert.ok(toolMsg)
  assert.match(toolMsg.content, /boom stage_message/)
})

test('ChatService.chat fails immediately on invalid baseUrl without backoff retries', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const originalFetch = global.fetch
  let fetchCalls = 0
  global.fetch = async () => {
    fetchCalls++
    throw new Error('fetch should not be called')
  }
  const startedAt = Date.now()
  try {
    await assert.rejects(
      () => ChatService.chat(
        { model: 'test', baseUrl: 'not a valid url', stream: false },
        [{ role: 'user', content: 'hi' }],
        []
      ),
      /URL/i
    )
  } finally {
    global.fetch = originalFetch
  }
  const elapsed = Date.now() - startedAt
  assert.equal(fetchCalls, 0)
  assert.ok(elapsed < 500, `expected immediate failure without retry backoff, took ${elapsed}ms`)
})

test('ContextCompactor.compactAsync does not mutate caller message content or tool_calls during summary truncation', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const longText = 'x'.repeat(3000)
  const longArgs = JSON.stringify({ payload: 'y'.repeat(3000) })
  const msg1 = {
    role: 'user',
    content: [{ type: 'text', text: longText }]
  }
  const msg2 = {
    role: 'assistant',
    content: 'calling tool',
    tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: longArgs } }]
  }
  const msg3 = { role: 'user', content: 'recent turn' }
  const history = [msg1, msg2, msg3]

  await ContextCompactor.compactAsync(history, {
    force: true,
    summaryInputBudgetTokens: 180,
    summarize: async () => 'summary ok'
  })

  assert.equal(msg1.content[0].text, longText)
  assert.equal(msg2.tool_calls[0].function.arguments, longArgs)
})

test('compacted history snapshots replace the old context and retain later turns', () => {
  const { resolveHistorySnapshots } = load('src/shared/historySnapshots.ts')
  const saved = [{ role: 'user', content: 'previous question' }, { role: 'assistant', content: 'previous answer' }]
  const history = [
    { role: 'user', content: 'obsolete uncompressed history' },
    { role: 'assistant', name: 'zipply_context_snapshot', content: JSON.stringify(saved) },
    { role: 'user', content: 'current question' }
  ]
  assert.deepEqual(resolveHistorySnapshots(history), [...saved, history[2]])
  assert.deepEqual(resolveHistorySnapshots([{ role: 'assistant', name: 'zipply_context_snapshot', content: 'broken' }]),
    [{ role: 'assistant', name: 'zipply_context_snapshot', content: 'broken' }])
})

test('summary requests do not serialize image data and keep the original history intact', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const image = `data:image/png;base64,${'a'.repeat(50000)}`
  const history = [
    { role: 'system', content: 'system' },
    { role: 'user', content: [{ type: 'text', text: 'Describe this' }, { type: 'image_url', image_url: { url: image } }] },
    { role: 'assistant', content: 'Description' },
    { role: 'user', content: 'Next question' }
  ]
  let called = false
  await ContextCompactor.compactAsync(history, {
    force: true, summaryInputBudgetTokens: 300,
    summarize: async chunk => {
      called = true
      assert.ok(!JSON.stringify(chunk).includes(image))
      assert.match(JSON.stringify(chunk), /прикреплено изображение/)
      return 'Description of earlier conversation'
    }
  })
  assert.ok(called)
  assert.equal(history[1].content[1].image_url.url, image)
})

test('summary failure preserves its cause without changing caller history', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const history = [{ role: 'system', content: 'system' }, { role: 'user', content: 'before' },
    { role: 'assistant', content: 'answer' }, { role: 'user', content: 'next' }]
  await assert.rejects(() => ContextCompactor.compactAsync(history, {
    force: true, summarize: async () => { throw new Error('HTTP 429: лимит исчерпан') }
  }), /История сохранена.*HTTP 429: лимит исчерпан/)
  assert.equal(history[1].content, 'before')
})

test('short history stays verbatim beyond 60 messages on a 512K model', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const history = [{ role: 'system', content: 'system' }, { role: 'user', content: 'read files' }]
  for (let i = 0; i < 30; i++) {
    history.push({ role: 'assistant', tool_calls: [{ id: String(i), function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: String(i), content: String(i) + 'x'.repeat(351) })
  }
  history.push({ role: 'user', content: 'continue' })
  const compacted = await ContextCompactor.compactAsync(history, {
    contextLength: 512000, summarize: async () => assert.fail('unnecessary summary')
  })
  assert.deepEqual(compacted, history)
})

test('resolveMessageAttachments tracks real user turns across synthetic runtime messages', async () => {
  const { resolveMessageAttachments } = load('src/main/agent/services/chat/messageSanitizer.ts')
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const { saveAttachment } = load('src/main/services/DocumentUploads.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-sanitizer-turns-'))
  try {
    const saved = await saveAttachment(dir, 'notes.txt', Buffer.from('important document content'))
    const docRel = saved.path

    // Only 2 real user turns overall, plus 2 synthetic runtime context messages (1 merged, 1 standalone or between turns).
    // Old logic stripped `name` and counted synthetic user messages as real turns, pushing real turn 1 out of the 2-turn media window!
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'turn 1 question' },
          { type: 'text', text: `zipply-document:${docRel}` }
        ]
      },
      { role: 'assistant', content: 'answer 1' },
      { role: 'user', name: ContextCompactor.RUNTIME_CONTEXT_NAME, content: '<agent_task_state_json>{}</agent_task_state_json>' },
      { role: 'assistant', content: 'ack runtime' },
      { role: 'user', name: ContextCompactor.RESUME_CONTEXT_NAME, content: 'resume ctx' },
      { role: 'user', content: 'turn 2 follow-up' }
    ]

    const resolved = await resolveMessageAttachments(messages, {
      model: 'test',
      workspacePath: dir
    })

    const firstTurnTextParts = resolved[0].content.map(p => p.text || '').join('\n')
    assert.match(firstTurnTextParts, /important document content/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('analyzePython rejects paths outside workspace root even with sourceText', async () => {
  const { analyzePython } = load('src/main/agent/services/PythonAnalysis.ts')
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-py-root-'))
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-py-outside-'))
  try {
    const outsideFile = path.join(outsideDir, 'secret.py')
    await fs.writeFile(outsideFile, 'x = 1\n')

    const resDisk = await analyzePython({ operation: 'diagnostics', path: outsideFile }, rootDir)
    assert.match(resDisk.error || '', /вне рабочей папки/i)

    const resSource = await analyzePython({ operation: 'diagnostics', path: path.join(outsideDir, 'virtual.py'), sourceText: 'x = 1\n' }, rootDir)
    assert.match(resSource.error || '', /вне рабочей папки/i)
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true })
    await fs.rm(outsideDir, { recursive: true, force: true })
  }
})


test('isPathInsideRoot and resolveWorkspaceAnalysisTarget tolerate Windows drive-letter casing differences', { skip: process.platform !== 'win32' }, async () => {
  const { resolveWorkspaceAnalysisTarget } = load('src/main/agent/services/LspClient.ts')
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-lsp-case-'))
  try {
    const virtualInRoot = path.join(rootDir, 'sub', 'virtual.py')
    const swappedDrive = /^[A-Z]:/.test(virtualInRoot)
      ? virtualInRoot[0].toLowerCase() + virtualInRoot.slice(1)
      : virtualInRoot[0].toUpperCase() + virtualInRoot.slice(1)

    const resolved = await resolveWorkspaceAnalysisTarget(swappedDrive, rootDir, true)
    assert.equal('error' in resolved, false, `unexpected error: ${resolved.error}`)
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true })
  }
})

test('image capability distinguishes GLM 5.3 from Flash and keeps old chats usable', async () => {
  const { allowsImages } = load('src/shared/modelImages.ts')
  const { resolveMessageAttachments } = load('src/main/agent/services/chat/messageSanitizer.ts')
  for (const id of ['glm-5.3','z-ai/glm-5.3','GLM-5-3-uncensored','deepseek/deepseek-chat']) assert.equal(allowsImages(id), false)
  for (const id of ['glm-5.3-flash','glm-5.4','z-ai-glm-5.3-flash','kimi-k3.1-pro','qwen4-35b','deepseek-v4.1-flash-1214-uncensored']) assert.equal(allowsImages(id), true)
  const photo = { role:'user', content:[{ type:'image_url', image_url:{ url:'data:image/png;base64,AAAA' } }] }
  const config = { model:'glm-5.3' }
  await assert.rejects(resolveMessageAttachments([photo], config), /принимает только текст/)
  const history = [photo, {role:'assistant',content:'ok'}, {role:'user',content:'continue'}]
  assert.doesNotMatch(JSON.stringify(await resolveMessageAttachments(history,config)), /image_url|base64/)
  assert.match(JSON.stringify(await resolveMessageAttachments(history,{model:'glm-5.3-flash'})), /image_url/)
})

test('model handoff keeps the goal and recent text but excludes tool data, scratchpads and media', () => {
  const { shortHistory, fitRejectedHistory } = load('src/shared/contextHandoff.ts')
  const history = [
    { role: 'user', content: 'first goal' },
    { role: 'assistant', content: 'private action', tool_calls: [{}] },
    { role: 'tool', content: 'private output'.repeat(1000) },
    { role: 'assistant', content: 'private status', isProgressUpdate: true },
    { role: 'user', content: [{ type: 'text', text: 'recent' }, { type: 'image_url', image_url: { url: 'private photo' } }] },
    { role: 'assistant', content: 'last response', reasoning_content: 'private notes' }
  ]
  const [brief] = shortHistory(history)
  assert.equal(brief.name, 'zipply_context_summary')
  assert.match(brief.content, /first goal[\s\S]*recent[\s\S]*last response/)
  assert.doesNotMatch(JSON.stringify(brief), /private/)
  const sys = { role: 'developer', content: 'rules' }
  const user = { role: 'user', content: 'current'.repeat(4000) }
  const action = { role: 'assistant', content: '', tool_calls: [{ id: 'a' }] }
  const result = { role: 'tool', tool_call_id: 'a', content: 'abc'.repeat(6000) }
  const isUser = m => m.role === 'user' && !m.name
  const adjusted = fitRejectedHistory([sys, ...history, user, action, result], isUser)
  assert.equal(adjusted[0], sys)
  assert.equal(adjusted[2], user)
  assert.equal(adjusted[3], action)
  assert.equal(adjusted[4].tool_call_id, 'a')
  assert.ok(adjusted[4].content.length < 8192)
  assert.equal(result.content.length, 18000)
  assert.equal(fitRejectedHistory([sys, user], isUser), undefined)
  const batch = Array.from({ length: 270 }, (_, i) => [
    { ...action, tool_calls: [{ id: String(i) }] },
    { ...result, tool_call_id: String(i), content: 'я🚀'.repeat(2600) }
  ]).flat()
  const cold = fitRejectedHistory([sys, action, result, user, ...batch], isUser)
  assert.equal(cold[1], user)
  assert.equal(cold.length, 542)
  assert.equal(cold.at(-1).tool_call_id, '269')
  assert.ok(cold.at(-1).content.isWellFormed())
  assert.ok(Buffer.byteLength(JSON.stringify(cold)) < 3 * 1024 * 1024)
})

test('HTTP 413 gets one local retry only, preserving the latest user request and skipping paid summarization', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const originalFetch = global.fetch
  const bodies = []
  const events = []
  const agent = { id: 'test-agent', name: 'Test', description: 'test', systemPrompt: 'sys', getTools: () => [] }
  const messages = [{ role: 'user', content: 'goal' }, { role: 'assistant', content: 'older'.repeat(3000) },
    { role: 'user', content: 'current prompt' }]
  global.fetch = async (_, init) => {
    bodies.push(JSON.parse(init.body))
    return Response.json({ error: { message: 'request too big' } }, { status: 413 })
  }
  try {
    await AgentRunner.run(agent, messages, { model: 'test', stream: false }, e => events.push(e))
    assert.equal(bodies.length, 2)
    assert.ok(JSON.stringify(bodies[1]).length < JSON.stringify(bodies[0]).length)
    assert.ok(bodies[1].messages.some(m => m.content === 'current prompt'))
    assert.ok(events.some(e => e.type === 'error'))
    assert.ok(!events.some(e => e.type === 'history' && e.messages.some(m => m.name === 'zipply_context_snapshot')))
    bodies.length = 0
    await AgentRunner.run(agent, messages.slice(-1), { model: 'test', stream: false }, () => {})
    assert.equal(bodies.length, 1)
    bodies.length = 0
    events.length = 0
    global.fetch = async (_, init) => {
      bodies.push(JSON.parse(init.body))
      return bodies.length === 1
        ? Response.json({ error: { message: 'provider context too large' } }, { status: 413 })
        : Response.json({ choices: [{ message: { content: 'Finished.' }, finish_reason: 'stop' }] })
    }
    await AgentRunner.run(agent, messages, { model: 'test', stream: false }, e => events.push(e))
    assert.equal(bodies.length, 2)
    assert.ok(events.some(e => e.type === 'history' && e.messages.some(m => m.name === 'zipply_context_snapshot')))
    assert.ok(!events.some(e => e.type === 'error'))
    let denied = 0
    global.fetch = async () => {
      denied++
      return Response.json({ error: { message: 'context budget exceeded' } }, { status: 402 })
    }
    await AgentRunner.run(agent, messages, { model: 'test', stream: false }, () => {})
    assert.equal(denied, 1)
  } finally { global.fetch = originalFetch }
})
