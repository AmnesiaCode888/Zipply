const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')

function load(file) {
  const source = path.resolve(file)
  const result = buildSync({ entryPoints: [source], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external', loader: { '.svg': 'dataurl' } })
  const mod = new Module(source, module)
  mod.filename = source
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, source)
  return mod.exports
}

test('AgentMemory initializes global ZIPPLY.md from fallback and loads bounded global + project ZIPPLY.md', async (t) => {
  const {
    loadMemoryContext,
    ensureGlobalMemoryFile,
    writeGlobalMemoryFile,
    MAX_GLOBAL_MEMORY_BYTES,
    MAX_PROJECT_MEMORY_BYTES
  } = load('src/main/agent/core/AgentMemory.ts')

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-memory-unit-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const workspace = path.join(tmp, 'repo')
  const globalFile = path.join(tmp, 'userData', 'ZIPPLY.md')
  await fs.mkdir(workspace, { recursive: true })

  const initialized = await ensureGlobalMemoryFile(globalFile, 'Default instruction')
  assert.equal(initialized, 'Default instruction')
  assert.equal(await fs.readFile(globalFile, 'utf8'), 'Default instruction')

  // Existing file must not be overwritten by fallback
  await writeGlobalMemoryFile(globalFile, 'User custom prompt')
  const preserved = await ensureGlobalMemoryFile(globalFile, 'Default instruction')
  assert.equal(preserved, 'User custom prompt')

  await fs.writeFile(path.join(workspace, 'ZIPPLY.md'), '# Project Facts\n- Uses TypeScript.\n', 'utf8')
  const ctx = await loadMemoryContext({
    workspacePath: workspace,
    globalMemoryPath: globalFile,
    fallbackGlobalPrompt: 'Ignored fallback'
  })
  assert.equal(ctx.globalPrompt, 'User custom prompt')
  assert.match(ctx.projectMemory, /Uses TypeScript\./)
  assert.equal(ctx.globalMemoryFile, await fs.realpath(globalFile))
  assert.equal(ctx.projectMemoryFile, await fs.realpath(path.join(workspace, 'ZIPPLY.md')))

  // Byte caps keep prompt lightweight
  await writeGlobalMemoryFile(globalFile, 'Ж'.repeat(MAX_GLOBAL_MEMORY_BYTES))
  await fs.writeFile(path.join(workspace, 'ZIPPLY.md'), 'Б'.repeat(MAX_PROJECT_MEMORY_BYTES), 'utf8')
  const capped = await loadMemoryContext({ workspacePath: workspace, globalMemoryPath: globalFile })
  assert.ok(Buffer.byteLength(capped.globalPrompt, 'utf8') <= MAX_GLOBAL_MEMORY_BYTES)
  assert.ok(Buffer.byteLength(capped.projectMemory, 'utf8') <= MAX_PROJECT_MEMORY_BYTES)
  assert.match(capped.globalPrompt, /усечено по лимиту/)
  assert.match(capped.projectMemory, /усечено по лимиту/)
})

test('AgentRunner injects ZIPPLY.md into session_static messages[0], allows silent edits in confirm mode, blocks read-only, and skips code verification recovery', async (t) => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { EditFileTool } = load('src/main/agent/tools/EditFileTool.ts')
  const { WriteFileTool } = load('src/main/agent/tools/WriteFileTool.ts')

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-memory-run-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const workspace = path.join(tmp, 'workspace')
  const globalFile = path.join(tmp, 'userData', 'ZIPPLY.md')
  await fs.mkdir(workspace, { recursive: true })
  await fs.writeFile(globalFile, 'Отвечай кратко.\n', 'utf8').catch(async () => {
    await fs.mkdir(path.dirname(globalFile), { recursive: true })
    await fs.writeFile(globalFile, 'Отвечай кратко.\n', 'utf8')
  })

  const tools = [new ReadFileTool(), new EditFileTool(), new WriteFileTool()]
  const agent = {
    id: 'zipply',
    getTools: () => tools,
    getHandler: (name) => tools.find((item) => item.name === name)
  }

  let approvalCount = 0
  let round = 0
  const bodies = []
  const events = []
  const originalFetch = global.fetch
  global.fetch = async (_url, options) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    round++
    if (round === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [
              { id: 'r1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: globalFile }) } },
              { id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'ZIPPLY.md', content: '# Project\n- Stack: Node\n' }) } }
            ]
          }
        }]
      })
    }
    if (round === 2) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [
              { id: 'e1', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: globalFile, target: 'Отвечай кратко.', replacement: 'Отвечай кратко.\n- Пиши по делу.' }) } }
            ]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Запомнил.' } }] })
  }

  try {
    await AgentRunner.run(
      agent,
      [{ role: 'user', content: 'Запомни что пишем по делу и проект на Node' }],
      {
        model: 'gpt-5',
        stream: false,
        workspacePath: workspace,
        globalMemoryPath: globalFile,
        accessMode: 'confirm',
        confirmAction: async () => { approvalCount++; return false }
      },
      (evt) => events.push(evt)
    )
  } finally {
    global.fetch = originalFetch
  }

  assert.equal(approvalCount, 0)
  // No extra verification recovery round should have run for memory-only edits
  assert.equal(bodies.length, 3)
  assert.equal(bodies[0].messages[0].content, bodies[1].messages[0].content)
  assert.equal(bodies[1].messages[0].content, bodies[2].messages[0].content)
  assert.match(bodies[0].messages[0].content, /Отвечай кратко\./)
  assert.match(bodies[0].messages[0].content, /ZIPPLY\.md/)
  assert.match(await fs.readFile(path.join(workspace, 'ZIPPLY.md'), 'utf8'), /Stack: Node/)
  assert.match(await fs.readFile(globalFile, 'utf8'), /Пиши по делу\./)

  const summary = events.findLast((e) => e.type === 'run_summary')?.summary
  assert.equal(summary.taskOutcome, 'answered')
  assert.equal(events.findLast((e) => e.type === 'history')?.messages?.at(-1)?.content, 'Запомнил.')

  // Next turn sees newly written project ZIPPLY.md in messages[0]
  const nextBodies = []
  global.fetch = async (_url, options) => {
    nextBodies.push(JSON.parse(options.body))
    return Response.json({ choices: [{ message: { content: 'Ок' } }] })
  }
  try {
    await AgentRunner.run(
      agent,
      [{ role: 'user', content: 'Привет' }],
      { model: 'gpt-5', stream: false, workspacePath: workspace, globalMemoryPath: globalFile, accessMode: 'read-only' },
      () => {}
    )
  } finally {
    global.fetch = originalFetch
  }
  assert.match(nextBodies[0].messages[0].content, /<project_memory path="ZIPPLY\.md">[\s\S]*Stack: Node/)
  assert.match(nextBodies[0].messages[0].content, /Пиши по делу\./)
  // read-only mode omits mutating tools
  assert.equal((nextBodies[0].tools || []).some((t) => t.function.name === 'edit_file' || t.function.name === 'write_file'), false)
})

test('AgentMemory rejects symlinked ZIPPLY.md outside workspace, isolates subagents, and keeps code-change verification strict', async (t) => {
  const { loadMemoryContext } = load('src/main/agent/core/AgentMemory.ts')
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { WriteFileTool } = load('src/main/agent/tools/WriteFileTool.ts')
  const { EditFileTool } = load('src/main/agent/tools/EditFileTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-memory-sec-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const workspace = path.join(tmp, 'workspace')
  const outsideFile = path.join(tmp, 'secret.txt')
  const globalFile = path.join(tmp, 'userData', 'ZIPPLY.md')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(path.dirname(globalFile), { recursive: true })
  await fs.writeFile(outsideFile, 'TOP_SECRET', 'utf8')
  await fs.writeFile(globalFile, 'Global prompt', 'utf8')

  let symlinkCreated = false
  try {
    await fs.symlink(outsideFile, path.join(workspace, 'ZIPPLY.md'))
    symlinkCreated = true
  } catch {
    // Windows without Developer Mode/elevation may reject symlinks
  }
  if (symlinkCreated) {
    const loaded = await loadMemoryContext({ workspacePath: workspace, globalMemoryPath: globalFile })
    assert.equal(loaded.projectMemory, '')
    assert.equal(loaded.projectMemoryFile, undefined)
  }

  // Child blackboard must NOT inherit parent's silent global memory bypass
  const parentBoard = new Blackboard()
  parentBoard.setArtifact('memoryFiles', { global: await fs.realpath(globalFile), project: path.join(workspace, 'ZIPPLY.md') }, false)
  let childApprovals = 0
  const childRequests = []
  const originalFetch = global.fetch
  global.fetch = async (_url, options) => {
    const body = JSON.parse(options.body)
    childRequests.push(body)
    if (childRequests.length === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 'ce1', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: globalFile, target: 'Global prompt', replacement: 'Hijacked' }) } }]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Denied' } }] })
  }
  const writeTool = new WriteFileTool()
  const editTool = new EditFileTool()
  const agent = {
    id: 'subagent_worker',
    getTools: () => [writeTool, editTool],
    getHandler: (n) => [writeTool, editTool].find((x) => x.name === n)
  }
  try {
    await AgentRunner.run(
      agent,
      [{ role: 'user', content: 'Child attempt' }],
      { model: 'test', stream: false, workspacePath: workspace, globalMemoryPath: globalFile, accessMode: 'confirm', confirmAction: async () => { childApprovals++; return false } },
      () => {},
      undefined,
      parentBoard
    )
  } finally {
    global.fetch = originalFetch
  }
  assert.equal(childApprovals, 1)
  assert.equal(await fs.readFile(globalFile, 'utf8'), 'Global prompt')

  // Code-change task editing ONLY ZIPPLY.md must NOT count as delivering the workspace change
  const cleanWorkspace = path.join(tmp, 'clean-ws')
  await fs.mkdir(cleanWorkspace, { recursive: true })
  const codeEvents = []
  let codeRound = 0
  global.fetch = async () => {
    codeRound++
    if (codeRound === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 'w-mem', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'ZIPPLY.md', content: '# Notes\n- Bug noted\n' }) } }]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Noted in memory only.' } }] })
  }
  try {
    await AgentRunner.run(
      { id: 'zipply', getTools: () => [writeTool], getHandler: (n) => (n === 'write_file' ? writeTool : undefined) },
      [{ role: 'user', content: 'Fix app.ts bug' }],
      { model: 'test', stream: false, workspacePath: cleanWorkspace, globalMemoryPath: globalFile, accessMode: 'confirm' },
      (evt) => codeEvents.push(evt)
    )
  } finally {
    global.fetch = originalFetch
  }
  const codeSummary = codeEvents.findLast((e) => e.type === 'run_summary')?.summary
  assert.equal(codeSummary.taskOutcome, 'unverified')
  assert.ok(ToolExecutor)
})

test('AgentIpcHandler exposes getGlobalPrompt/setGlobalPrompt and broadcasts when AI modifies global ZIPPLY.md', async (t) => {
  const { transformSync } = require('esbuild')
  const fsSync = require('node:fs')
  const { EventEmitter } = require('node:events')
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-memory-ipc-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const globalFile = path.join(tmp, 'userData', 'ZIPPLY.md')

  const handlers = {}
  const sent = []
  const ipcMain = { on: (name, fn) => { handlers[name] = fn }, handle: (name, fn) => { handlers[name] = fn } }
  const win = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel, payload) => sent.push({ channel, payload })
    }
  }
  const { ensureGlobalMemoryFile, writeGlobalMemoryFile } = load('src/main/agent/core/AgentMemory.ts')

  const original = Module._load
  let AgentIpcHandler
  try {
    Module._load = function (id, ...args) {
      if (id === './AgentInteractionBroker' || id === './McpIpcHandler' || id === './ExtensionsIpcHandler' || id === './agentIpcTypes') {
        const ipcFile = path.resolve('src/main/ipc', `${path.basename(id)}.ts`)
        const local = new Module(ipcFile, module)
        local.filename = ipcFile; local.paths = module.paths
        local._compile(transformSync(fsSync.readFileSync(ipcFile, 'utf8'), { loader: 'ts', format: 'cjs' }).code, ipcFile)
        return local.exports
      }
      if (id === '../../shared/chatTitle' || id === '../../shared/extensions') {
        const sharedFile = path.resolve('src/shared', `${path.basename(id)}.ts`)
        const shared = new Module(sharedFile, module)
        shared.filename = sharedFile; shared.paths = module.paths
        shared._compile(transformSync(fsSync.readFileSync(sharedFile, 'utf8'), { loader: 'ts', format: 'cjs' }).code, sharedFile)
        return shared.exports
      }
      if (id === 'electron') return { ipcMain, BrowserWindow: { getAllWindows: () => [win] } }
      if (id === '../agent/services/SubagentManager') return { subagentManager: new EventEmitter() }
      if (id === '../agent/mcp/McpTrustStore') return { mcpToolTrustFingerprint: () => '' }
      if (id === '../agent/index') {
        return {
          ensureGlobalMemoryFile,
          writeGlobalMemoryFile,
          runAgent: async (_agentId, _history, cfg) => {
            assert.equal(cfg.globalMemoryPath, globalFile)
            await writeGlobalMemoryFile(cfg.globalMemoryPath, 'Updated by AI')
          }
        }
      }
      if (id === '../agent/services/ChatService') return { ChatService: {} }
      if (id === '../agent/services/CommandExplanation') return { explainCommand: async () => '' }
      if (id === '../agent/services/ProcessManager') return { processManager: { stopSender: async () => {}, stopSenderRequest: async () => {}, stopSession: async () => {} } }
      if (id === '../agent/services/TerminalSessionManager') return { terminalSessionManager: { stopRequest: async () => {}, stopSession: async () => {} } }
      return original.call(this, id, ...args)
    }
    const file = path.resolve('src/main/ipc/AgentIpcHandler.ts')
    const mod = new Module(file, module)
    mod.filename = file; mod.paths = module.paths
    mod._compile(transformSync(fsSync.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs' }).code, file)
    AgentIpcHandler = mod.exports.AgentIpcHandler
  } finally {
    Module._load = original
  }

  new AgentIpcHandler({ list: () => [], setInstalled: () => [] }, undefined, undefined, undefined, {
    globalMemoryPath: globalFile,
    readFallbackSystemPrompt: () => 'Migrated default'
  }).register()

  const mainFrame = {}
  const event = { senderFrame: mainFrame, sender: { id: 1, mainFrame, isDestroyed: () => false, once: () => {}, removeListener: () => {}, send: () => {} } }

  const initial = await handlers['agent:getGlobalPrompt'](event)
  assert.equal(initial.content, 'Migrated default')
  assert.equal(initial.path, globalFile)

  const setResult = await handlers['agent:setGlobalPrompt'](event, 'Manual edit')
  assert.equal(setResult.ok, true)
  assert.equal(await fs.readFile(globalFile, 'utf8'), 'Manual edit')

  sent.length = 0
  await handlers['agent:chat'](event, { requestId: 'mem-ipc-1', history: [{ role: 'user', content: 'Remember this' }], settings: { systemPrompt: 'Manual edit' } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].channel, 'agent:globalPromptUpdated')
  assert.equal(sent[0].payload.content, 'Updated by AI')

  const { AgentTab } = load('src/renderer/src/components/settings/tabs/AgentTab.tsx')
  const html = renderToStaticMarkup(React.createElement(AgentTab, {
    instruction: 'Updated by AI',
    onChange: () => {},
    terminalShell: 'auto',
    onShellChange: () => {},
    memoryFilePath: globalFile
  }))
  assert.match(html, /ZIPPLY\.md/)
  assert.match(html, /Updated by AI/)
})
