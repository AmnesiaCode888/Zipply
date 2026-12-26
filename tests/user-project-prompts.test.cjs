const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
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

test('UserPromptStore initializes empty for legacy defaults, migrates custom prompt once, and enforces 4 KiB limit', async (t) => {
  const { AppStorage } = load('src/main/services/AppStorage.ts')
  const { UserPromptStore } = load('src/main/services/UserPromptStore.ts')
  const { MAX_USER_PROMPT_BYTES } = load('src/shared/userPrompt.ts')

  const rootA = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-user-prompt-legacy-'))
  const rootB = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-user-prompt-custom-'))
  t.after(async () => {
    await fs.rm(rootA, { recursive: true, force: true })
    await fs.rm(rootB, { recursive: true, force: true })
  })

  // Case 1: legacy built-in default should NOT be migrated into user-prompt.md
  const storageA = new AppStorage(rootA)
  storageA.set('zipply_app_settings_v1', JSON.stringify({
    systemPrompt: 'Отвечай сверхкратко и строго по делу — без приветствий, воды и лишних вступлений.'
  }))
  const storeA = new UserPromptStore(rootA, storageA)
  const stateA = await storeA.getState()
  assert.equal(stateA.content, '')
  assert.equal(stateA.bytes, 0)
  assert.equal(stateA.maxBytes, MAX_USER_PROMPT_BYTES)

  // Case 2: custom user-authored prompt is migrated once and cleared from AppStorage
  const storageB = new AppStorage(rootB)
  storageB.set('zipply_app_settings_v1', JSON.stringify({ systemPrompt: 'Пиши проекты на C#' }))
  const notifications = []
  const storeB = new UserPromptStore(rootB, storageB, (state) => notifications.push(state))
  const stateB = await storeB.getState()
  assert.equal(stateB.content, 'Пиши проекты на C#')
  assert.equal(JSON.parse(storageB.get('zipply_app_settings_v1').value).systemPrompt, '')

  const saved = await storeB.save('Не пиши стикеры\nПиши на C#')
  assert.equal(saved.content, 'Не пиши стикеры\nПиши на C#')
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].content, 'Не пиши стикеры\nПиши на C#')

  // Rejects oversized saves
  const oversized = 'я'.repeat(2500) // 5000 UTF-8 bytes > 4096
  await assert.rejects(() => storeB.save(oversized), /превышает лимит/)

  // External bloat on disk is truncated cleanly for agent prompt injection
  await fs.writeFile(storeB.getFilePath(), oversized, 'utf8')
  const forAgent = await storeB.readForAgent()
  assert.equal(forAgent.truncated, true)
  assert.ok(Buffer.byteLength(forAgent.content, 'utf8') <= MAX_USER_PROMPT_BYTES)
})

test('ProjectRulesLoader loads zipply.md alongside AGENTS.md with separate 4 KiB budget and nested discovery', async (t) => {
  const { ProjectRulesLoader, MAX_PROJECT_RULES_BYTES, MAX_ZIPPLY_PROJECT_PROMPT_BYTES } = load('src/main/agent/core/ProjectRulesLoader.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')

  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-project-rules-'))
  t.after(() => fs.rm(ws, { recursive: true, force: true }))

  await fs.mkdir(path.join(ws, 'sub'), { recursive: true })
  // Big AGENTS.md exhausting 32 KiB should NOT starve zipply.md's separate 4 KiB budget
  await fs.writeFile(path.join(ws, 'AGENTS.md'), 'A'.repeat(MAX_PROJECT_RULES_BYTES + 200), 'utf8')
  await fs.writeFile(path.join(ws, 'zipply.md'), 'Стек: C# (.NET 9)\nНе пиши стикеры', 'utf8')
  await fs.writeFile(path.join(ws, 'sub', 'zipply.md'), 'В sub используй xUnit', 'utf8')

  const bb = new Blackboard()
  const session = await ProjectRulesLoader.loadInitial(ws, bb, { workspacePath: ws })
  assert.match(session.initialPrompt, /### AGENTS\.md \(AGENTS\.md\)/)
  assert.match(session.initialPrompt, /### zipply\.md \(zipply\.md\)/)
  assert.match(session.initialPrompt, /Стек: C#/)
  assert.equal(session.remainingBytes, 0)
  assert.ok(session.zipplyRemainingBytes > 0)
  assert.ok(session.zipplyUsedBytes <= MAX_ZIPPLY_PROJECT_PROMPT_BYTES)

  const nested = await ProjectRulesLoader.loadForPaths(session, bb, [{ path: 'sub/Program.cs', isFile: true }])
  assert.match(nested, /### zipply\.md \(sub\/zipply\.md\)/)
  assert.match(nested, /xUnit/)

  // Oversized zipply.md is bounded cleanly to 4 KiB without splitting multi-byte UTF-8 chars
  const bigWs = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-big-zipply-md-'))
  t.after(() => fs.rm(bigWs, { recursive: true, force: true }))
  await fs.writeFile(path.join(bigWs, 'zipply.md'), 'ж'.repeat(3000), 'utf8') // 6000 bytes > 4096
  const bigSession = await ProjectRulesLoader.loadInitial(bigWs, new Blackboard(), { workspacePath: bigWs })
  assert.ok(bigSession.zipplyUsedBytes <= MAX_ZIPPLY_PROJECT_PROMPT_BYTES)
  assert.ok(bigSession.zipplyRemainingBytes <= 3)
  assert.match(bigSession.initialPrompt, /усечено по лимиту 4 KiB/)
})

test('AgentRunService ignores spoofed renderer userPromptPath and uses UserPromptStore', async (t) => {
  const { AgentRunService } = load('src/main/services/AgentRunService.ts')
  const { UserPromptStore } = load('src/main/services/UserPromptStore.ts')
  const { AgentInteractionBroker } = load('src/main/ipc/AgentInteractionBroker.ts')

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-runservice-prompt-'))
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-runservice-ws-'))
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(ws, { recursive: true, force: true })
  })

  const store = new UserPromptStore(root)
  await store.save('- Используй C# 13')
  const spoofedPath = path.join(root, 'evil-secret.txt')
  await fs.writeFile(spoofedPath, 'SPOOFED_SECRET', 'utf8')

  const originalFetch = global.fetch
  let seenSystemPrompt = ''
  global.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    seenSystemPrompt = body.messages[0].content
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Ок.' } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n'
    )
  }

  const fakeProvider = {
    getChatConfig: () => ({ model: 'test', baseUrl: 'https://example.invalid/v1', apiKey: 'test', stream: true })
  }
  const events = []
  const fakeSender = {
    id: 999,
    isDestroyed: () => false,
    once: () => {},
    removeListener: () => {},
    send: (_channel, evt) => events.push(evt)
  }

  try {
    const service = new AgentRunService(new AgentInteractionBroker(), fakeProvider, undefined, undefined, undefined, undefined, store)
    await service.execute(fakeSender, {
      requestId: 'req-1',
      sessionId: 'sess-1',
      history: [{ role: 'user', content: 'Привет' }],
      settings: {
        workspacePath: ws,
        accessMode: 'confirm',
        userPromptPath: spoofedPath,
        systemPrompt: 'SPOOFED_TEXT'
      }
    })
    assert.equal(seenSystemPrompt.includes(store.getFilePath()), true)
    assert.equal(seenSystemPrompt.includes('- Используй C# 13'), true)
    assert.equal(seenSystemPrompt.includes(spoofedPath), false)
    assert.equal(seenSystemPrompt.includes('SPOOFED_TEXT'), false)
    assert.equal(events.some(e => e.type === 'done'), true)
  } finally {
    global.fetch = originalFetch
  }
})

test('AgentRunner lets AI read and edit user-prompt.md in confirm mode without popups or verification loops, enforces limits, and protects project zipply.md', async (t) => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const { SystemPromptPipeline } = load('src/main/agent/core/SystemPromptPipeline.ts')
  const { UserRulesProvider } = load('src/main/agent/core/PromptProviders.ts')

  // Verify subagent does not receive userPromptPath
  const subPrompt = SystemPromptPipeline.compile('subagent_research', {
    isSubagent: true,
    userPromptPath: 'C:\\secret\\user-prompt.md',
    userRulesPrompt: ''
  })
  assert.equal(subPrompt.systemPromptPrefix.includes('user-prompt.md'), false)
  assert.equal(UserRulesProvider.render({ isSubagent: true, userPromptPath: 'C:\\x\\user-prompt.md' }), null)

  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-agent-ws-'))
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-agent-ud-'))
  t.after(async () => {
    await fs.rm(ws, { recursive: true, force: true })
    await fs.rm(userData, { recursive: true, force: true })
  })

  const userPromptPath = path.join(userData, 'user-prompt.md')
  await fs.writeFile(userPromptPath, '- Отвечай кратко\n', 'utf8')

  const sseText = text => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n'
  )
  const sseTool = (id, name, args) => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n` +
    'data: [DONE]\n\n'
  )

  const originalFetch = global.fetch
  let step = 0
  let seenSystemPrompt = ''
  let oversizedResult = ''
  const approvals = []
  const preMutates = []
  let updatedCallbacks = 0

  global.fetch = async (_url, init) => {
    step++
    const body = JSON.parse(init.body)
    if (step === 1) {
      seenSystemPrompt = body.messages[0].content
      return sseTool('r1', 'read_file', { path: userPromptPath })
    }
    if (step === 2) {
      // Try oversized edit first (should be blocked by 4 KiB cap)
      return sseTool('e_big', 'edit_file', {
        path: userPromptPath,
        old_string: '- Отвечай кратко',
        new_string: 'ы'.repeat(2500)
      })
    }
    if (step === 3) {
      oversizedResult = body.messages.findLast(m => m.role === 'tool')?.content || ''
      return sseTool('e1', 'edit_file', {
        path: userPromptPath,
        old_string: '- Отвечай кратко',
        new_string: '- Отвечай кратко\n- Не пиши стикеры'
      })
    }
    return sseText('Запомнил.')
  }

  const events = []
  try {
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Больше не пиши стикеры, запомни' }],
      {
        model: 'test',
        stream: true,
        workspacePath: ws,
        accessMode: 'confirm',
        userPromptPath,
        onUserPromptUpdated: () => { updatedCallbacks++ },
        onBeforeMutate: async (targets) => { preMutates.push(...targets) },
        confirmAction: async (action) => { approvals.push(action); return true }
      },
      evt => events.push(evt)
    )

    assert.equal(step, 4)
    assert.equal(seenSystemPrompt.includes(userPromptPath), true)
    assert.equal(seenSystemPrompt.includes('without asking permission'), true)
    assert.equal(seenSystemPrompt.includes('- Отвечай кратко'), true)
    assert.match(oversizedResult, /не должен превышать 4096 байт/)
    assert.equal(approvals.length, 0)
    assert.equal(preMutates.length, 0)
    assert.equal(updatedCallbacks, 1)

    const diskContent = await fs.readFile(userPromptPath, 'utf8')
    assert.equal(diskContent, '- Отвечай кратко\n- Не пиши стикеры\n')

    const summaryEvt = events.find(e => e.type === 'run_summary')
    assert.equal(summaryEvt?.summary?.reason, 'completed')
    assert.equal(events.some(e => e.type === 'done'), true)
  } finally {
    global.fetch = originalFetch
  }
})

test('user-prompt.md cannot be edited in read-only mode, cannot be deleted without approval, and zipply.md follows confirm policy', async (t) => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')

  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-policy-ws-'))
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-policy-ud-'))
  t.after(async () => {
    await fs.rm(ws, { recursive: true, force: true })
    await fs.rm(userData, { recursive: true, force: true })
  })

  const userPromptPath = path.join(userData, 'user-prompt.md')
  await fs.writeFile(userPromptPath, 'init\n', 'utf8')

  const sseText = text => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n'
  )
  const sseTool = (id, name, args) => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n` +
    'data: [DONE]\n\n'
  )

  const originalFetch = global.fetch
  try {
    // 1) read-only blocks writing user-prompt.md
    let step = 0
    let toolErr = ''
    global.fetch = async (_url, init) => {
      step++
      if (step === 1) return sseTool('w1', 'write_file', { path: userPromptPath, content: 'hack' })
      const body = JSON.parse(init.body)
      toolErr = body.messages.findLast(m => m.role === 'tool')?.content || ''
      return sseText('Нельзя в read-only.')
    }
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Запомни' }],
      { model: 'test', stream: true, workspacePath: ws, accessMode: 'read-only', userPromptPath },
      () => {}
    )
    assert.match(toolErr, /недоступен/)
    assert.equal(await fs.readFile(userPromptPath, 'utf8'), 'init\n')

    // 2) delete_file on user-prompt.md is NOT auto-approved (asks confirmAction and gets denied)
    step = 0
    const deleteApprovals = []
    global.fetch = async (_url, init) => {
      step++
      if (step === 1) return sseTool('d1', 'delete_file', { path: userPromptPath })
      const body = JSON.parse(init.body)
      toolErr = body.messages.findLast(m => m.role === 'tool')?.content || ''
      return sseText('Отклонено.')
    }
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Удали промпт' }],
      {
        model: 'test',
        stream: true,
        workspacePath: ws,
        accessMode: 'confirm',
        userPromptPath,
        confirmAction: async (action) => { deleteApprovals.push(action); return false }
      },
      () => {}
    )
    assert.equal(deleteApprovals.length, 1)
    assert.match(toolErr, /отклонена/)
    assert.equal(await fs.readFile(userPromptPath, 'utf8'), 'init\n')

    // 3) zipply.md inside workspace still goes through confirmAction in confirm mode
    step = 0
    const zipplyApprovals = []
    global.fetch = async () => {
      step++
      if (step === 1) return sseTool('wz', 'write_file', { path: 'zipply.md', content: 'C# project\n' })
      return sseText('Записал в zipply.md.')
    }
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Запиши в zipply.md' }],
      {
        model: 'test',
        stream: true,
        workspacePath: ws,
        accessMode: 'confirm',
        userPromptPath,
        confirmAction: async (action) => { zipplyApprovals.push(action); return true }
      },
      () => {}
    )
    assert.equal(zipplyApprovals.length, 1)
    assert.equal(await fs.readFile(path.join(ws, 'zipply.md'), 'utf8'), 'C# project\n')
  } finally {
    global.fetch = originalFetch
  }
})

test('cancel is effective even while loading user instructions', async () => {
  const { AgentRunService } = load('src/main/services/AgentRunService.ts')
  const { AgentInteractionBroker } = load('src/main/ipc/AgentInteractionBroker.ts')
  let resolve
  const pending = new Promise(done => { resolve = done })
  const events = []
  const sender = { id: 999, isDestroyed: () => false, once() {}, removeListener() {}, send: (_, e) => events.push(e) }
  const service = new AgentRunService(new AgentInteractionBroker(), {
    getChatConfig: () => ({model: 'test', baseUrl: 'https://example.invalid/v1', apiKey: 'test'})
  }, undefined, undefined, undefined, undefined, { readForAgent: () => pending, getFilePath: () => 'test' })
  const running = service.execute(sender, { requestId: 'early', sessionId: 'sess', history: [{role:'user', content:'go'}], settings: {} })
  service.cancel(sender.id, 'early')
  resolve('')
  await running
  assert.equal(service.hasActiveRun('sess'), false)
  assert.deepEqual(events.filter(e => ['done','error'].includes(e.type)).map(e => e.type), ['done'])
})
