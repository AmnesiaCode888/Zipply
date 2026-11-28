const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs/promises')

function load(file) {
  const source = path.resolve(file)
  const result = buildSync({ entryPoints: [source], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(source, module)
  mod.filename = source
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, source)
  return mod.exports
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('spawn_agent returns a running child immediately and manage_agents can await its report', async () => {
  const { SpawnAgentTool } = load('src/main/agent/tools/SpawnAgentTool.ts')
  const { SubagentManager } = load('src/main/agent/services/SubagentManager.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-background-subagent-'))
  const originalFetch = global.fetch
  const childRequest = deferred()
  const releaseChild = deferred()
  global.fetch = async () => {
    childRequest.resolve()
    return releaseChild.promise
  }

  try {
    const manager = new SubagentManager()
    const board = new Blackboard()
    board.setArtifact('config', { model: 'test', stream: false, workspacePath: dir, requestId: 'root-a' }, false)
    board.setArtifact('rootAgentRunId', 'root-a', false)
    board.setArtifact('parentAgentTools', [], false)

    const execution = new SpawnAgentTool(manager).execute(JSON.stringify({ task: 'Return a short result', role: 'explorer' }), board)
    await childRequest.promise
    const immediate = await Promise.race([
      execution,
      new Promise((_, reject) => setTimeout(() => reject(new Error('spawn_agent waited for the child')), 500))
    ])
    assert.equal(immediate.data.status, 'running')
    assert.equal(immediate.data.subagents.length, 1)
    assert.equal(manager.get({ rootRunId: 'root-a' }, immediate.data.agentId).status, 'running')

    releaseChild.resolve(Response.json({
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
      choices: [{ message: { content: 'Short result.' } }]
    }))
    const report = await manager.wait({ rootRunId: 'root-a' }, immediate.data.agentId, 3000)
    assert.equal(report.status, 'completed')
    assert.match(report.summary, /Short result/)
  } finally {
    global.fetch = originalFetch
    releaseChild.resolve(Response.json({ choices: [{ message: { content: 'cleanup' } }] }))
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('subagents do not receive spawn_agent or manage_agents and cannot spawn nested subagents', async () => {
  const { SpawnAgentTool } = load('src/main/agent/tools/SpawnAgentTool.ts')
  const { ManageSubagentsTool } = load('src/main/agent/tools/ManageSubagentsTool.ts')
  const { SubagentManager } = load('src/main/agent/services/SubagentManager.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-no-nested-subagent-'))
  const originalFetch = global.fetch
  const requestedToolNames = []
  global.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'))
    requestedToolNames.push((body.tools || []).map(tool => tool.function?.name))
    return Response.json({ choices: [{ message: { content: 'Done without nesting.' } }] })
  }

  try {
    const manager = new SubagentManager()
    const spawnTool = new SpawnAgentTool(manager)
    const manageTool = new ManageSubagentsTool(manager)
    const board = new Blackboard()
    board.setArtifact('config', { model: 'test', stream: false, workspacePath: dir, requestId: 'root-nest' }, false)
    board.setArtifact('rootAgentRunId', 'root-nest', false)
    board.setArtifact('parentAgentTools', [spawnTool, manageTool], false)

    const result = await spawnTool.execute(JSON.stringify({ task: 'Inspect module', role: 'reviewer', wait: true }), board)
    assert.equal(result.error, false)
    assert.deepEqual(requestedToolNames[0], [])

    const childBoard = board.createChild()
    childBoard.setArtifact('subagentDepth', 1, false)
    const nestedAttempt = await spawnTool.execute(JSON.stringify({ task: 'Nested task', role: 'explorer' }), childBoard)
    assert.equal(nestedAttempt.error, true)
    assert.match(nestedAttempt.formattedContent, /глубина/i)
  } finally {
    global.fetch = originalFetch
    await fs.rm(dir, { recursive: true, force: true })
  }
})

function loadBundle() {
  const filename = path.join(__dirname, 'agent-subagent-lifecycle.bundle.cjs')
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        export { AgentBase } from '../src/main/agent/core/AgentBase'
        export { AgentRunner } from '../src/main/agent/core/AgentRunner'
        export { Blackboard } from '../src/main/agent/core/Blackboard'
        export { SubagentManager } from '../src/main/agent/services/SubagentManager'
        export { SpawnAgentTool } from '../src/main/agent/tools/SpawnAgentTool'
        export { ToolBase } from '../src/main/agent/tools/ToolBase'
        export { ReadFileTool } from '../src/main/agent/tools/ReadFileTool'
        export { LoadSkillTool } from '../src/main/agent/skills/LoadSkillTool'
        export { SkillRepository } from '../src/main/agent/skills/SkillRepository'
      `,
      resolveDir: __dirname
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false
  })
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(outputFiles[0].text, filename)
  return mod.exports
}

test('mid-run plugin/MCP tool loaded by parent is inherited by subsequent spawn_agent worker', async t => {
  const { AgentBase, AgentRunner, SubagentManager, SpawnAgentTool, ToolBase } = loadBundle()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-live-tools-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  class DynamicPluginTool extends ToolBase {
    get name() { return 'plugin_dynamic_tool' }
    get description() { return 'Dynamically loaded plugin tool' }
    get parameters() { return {} }
    getExecutionPolicy() { return { mutates: true, parallelSafe: false, cacheable: false } }
    async execute() { return { success: true, formattedContent: 'dynamic ok' } }
  }

  class MockLoaderTool extends ToolBase {
    constructor(agent) { super(); this.agent = agent }
    get name() { return 'mock_loader' }
    get description() { return 'Loads a dynamic tool' }
    get parameters() { return {} }
    getExecutionPolicy() { return { mutates: false, parallelSafe: false, cacheable: false } }
    async execute() {
      this.agent.addTool(new DynamicPluginTool())
      return { success: true, formattedContent: 'loaded plugin_dynamic_tool' }
    }
  }

  class ParentAgent extends AgentBase {
    get id() { return 'test_parent' }
    get name() { return 'Parent' }
    getSystemPrompt() { return 'Parent system prompt.' }
  }

  const manager = new SubagentManager()
  const parent = new ParentAgent()
  parent.addTool(new MockLoaderTool(parent))
  parent.addTool(new SpawnAgentTool(manager))

  const originalFetch = global.fetch
  t.after(() => { global.fetch = originalFetch })

  const requests = []
  let step = 0
  global.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'))
    requests.push(body)
    step++
    if (step === 1) {
      return Response.json({
        choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'mock_loader', arguments: '{}' } }] } }]
      })
    }
    if (step === 2) {
      return Response.json({
        choices: [{ message: { content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'spawn_agent', arguments: JSON.stringify({ task: 'Run dynamic tool', role: 'worker', use_worktree: false, wait: true }) } }] } }]
      })
    }
    if (step === 3) {
      return Response.json({
        choices: [{ message: { content: null, tool_calls: [{ id: 'c3', type: 'function', function: { name: 'plugin_dynamic_tool', arguments: '{}' } }] } }]
      })
    }
    if (step === 4) {
      return Response.json({ choices: [{ message: { content: 'Worker done.' } }] })
    }
    return Response.json({ choices: [{ message: { content: 'Parent done.' } }] })
  }

  await AgentRunner.run(
    parent,
    [{ role: 'user', content: 'Load dynamic tool then delegate to worker' }],
    { model: 'test', stream: false, workspacePath: dir, accessMode: 'automatic', requestId: 'root-live-tools' },
    () => {}
  )

  const workerRequest = requests.find(req => /<subagent_role role="worker">/.test(String(req.messages?.[0]?.content || '')))
  assert.ok(workerRequest, 'expected worker subagent request')
  const workerToolNames = (workerRequest.tools || []).map(tool => tool.function?.name)
  assert.ok(workerToolNames.includes('plugin_dynamic_tool'), `Expected plugin_dynamic_tool in worker tools, got: ${JSON.stringify(workerToolNames)}`)
  const workerFollowup = requests.find(req =>
    /<subagent_role role="worker">/.test(String(req.messages?.[0]?.content || '')) &&
    req.messages.some(m => m.role === 'tool' && m.tool_call_id === 'c3')
  )
  assert.ok(workerFollowup, 'expected worker to execute inherited plugin_dynamic_tool')
  const toolMsg = workerFollowup.messages.find(m => m.role === 'tool' && m.tool_call_id === 'c3')
  assert.match(String(toolMsg.content), /dynamic ok/)
})

test('parent mid-run load_skill propagates loaded_skills and isolated allowedExternalReadRoots without leaking extensionRuntimeContext', async t => {
  const { AgentBase, AgentRunner, Blackboard, SubagentManager, SpawnAgentTool, ReadFileTool, LoadSkillTool, SkillRepository, ToolBase } = loadBundle()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-skill-subagent-'))
  const wsDir = path.join(dir, 'workspace')
  const skillsRoot = path.join(dir, 'skills')
  const skillDir = path.join(skillsRoot, 'audit-skill')
  await fs.mkdir(wsDir, { recursive: true })
  await fs.mkdir(path.join(skillDir, 'references'), { recursive: true })
  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: audit-skill\ndescription: Audit skill.\n---\nFollow Rule 42 strictly.\n',
    'utf8'
  )
  const guidePath = path.join(skillDir, 'references', 'guide.md')
  await fs.writeFile(guidePath, 'External reference guide 42.', 'utf8')
  const realSkillDir = await fs.realpath(skillDir)
  const realGuidePath = await fs.realpath(guidePath)
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const repo = new SkillRepository([{ path: skillsRoot, scope: 'user', source: 'zipply' }])
  const skills = await repo.discover()

  class ParentAgent extends AgentBase {
    get id() { return 'test_parent_skill' }
    get name() { return 'Parent' }
    getSystemPrompt() { return 'Parent prompt.' }
  }

  const manager = new SubagentManager()
  const parent = new ParentAgent()
  parent.addTool(new LoadSkillTool(skills, repo, async () => []))
  parent.addTool(new ReadFileTool())
  parent.addTool(new SpawnAgentTool(manager))

  const originalFetch = global.fetch
  t.after(() => { global.fetch = originalFetch })

  const requests = []
  let step = 0
  global.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'))
    requests.push(body)
    step++
    if (step === 1) {
      return Response.json({
        choices: [{ message: { content: null, tool_calls: [{ id: 's1', type: 'function', function: { name: 'load_skill', arguments: JSON.stringify({ skillId: 'audit-skill' }) } }] } }]
      })
    }
    if (step === 2) {
      return Response.json({
        choices: [{ message: { content: null, tool_calls: [{ id: 's2', type: 'function', function: { name: 'spawn_agent', arguments: JSON.stringify({ task: 'Read external skill guide', role: 'explorer', wait: true }) } }] } }]
      })
    }
    if (step === 3) {
      return Response.json({
        choices: [{ message: { content: null, tool_calls: [{ id: 'c-read', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: realGuidePath }) } }] } }]
      })
    }
    if (step === 4) {
      return Response.json({ choices: [{ message: { content: 'Read guide successfully.' } }] })
    }
    return Response.json({ choices: [{ message: { content: 'Parent finished.' } }] })
  }

  await AgentRunner.run(
    parent,
    [{ role: 'user', content: 'Load audit-skill and spawn explorer to read guide.md' }],
    {
      model: 'test',
      stream: false,
      workspacePath: wsDir,
      accessMode: 'automatic',
      requestId: 'root-skill-prop',
      extensionRuntimeContext: '<attached_mcp_resource server="s1" uri="u1">PARENT_ONLY_RESOURCE</attached_mcp_resource>\n<activated_skill name="manual">PARENT_ONLY_SKILL</activated_skill>',
      availableSkillsSummary: 'Use load_skill or save_skill.',
      availableMcpSummary: 'Use manage_mcp or search_tools.'
    },
    () => {}
  )

  assert.equal(requests.length, 5)
  const childSystemPrompt = String(requests[2].messages[0]?.content || '')
  const childAllPromptText = requests[2].messages.map(m => String(m.content || '')).join('\n')
  assert.match(childSystemPrompt, /Follow Rule 42 strictly\./)
  assert.doesNotMatch(childAllPromptText, /PARENT_ONLY_RESOURCE/)
  assert.doesNotMatch(childAllPromptText, /PARENT_ONLY_SKILL/)
  assert.doesNotMatch(childAllPromptText, /\bsave_skill\b/)
  assert.doesNotMatch(childAllPromptText, /\bmanage_mcp\b/)

  const childToolResult = requests[3].messages.find(m => m.role === 'tool' && m.tool_call_id === 'c-read')
  assert.ok(childToolResult, 'expected read_file tool result in child round 2')
  assert.match(String(childToolResult.content), /External reference guide 42\./)

  // Verify child Blackboard mutation of allowedExternalReadRoots does not pollute parent Set
  const parentBoard = new Blackboard()
  const parentRoots = new Set([realSkillDir])
  parentBoard.setArtifact('allowedExternalReadRoots', parentRoots, false)

  let capturedChildBoard = null
  class MutateRootsTool extends ToolBase {
    get name() { return 'mutate_roots' }
    get description() { return 'Mutates allowedExternalReadRoots on child board' }
    get parameters() { return {} }
    getExecutionPolicy() { return { mutates: false, parallelSafe: false, cacheable: false } }
    async execute(_args, board) {
      capturedChildBoard = board
      const roots = board.getArtifact('allowedExternalReadRoots')
      if (roots instanceof Set) roots.add('/child/only/root')
      return { success: true, formattedContent: 'mutated' }
    }
  }
  class ChildAgent extends AgentBase {
    get id() { return 'child_isolation_check' }
    get name() { return 'Child' }
    getSystemPrompt() { return 'Child prompt.' }
  }
  const child = new ChildAgent()
  child.addTool(new MutateRootsTool())

  let isoStep = 0
  global.fetch = async () => {
    isoStep++
    if (isoStep === 1) {
      return Response.json({
        choices: [{ message: { content: null, tool_calls: [{ id: 'm1', type: 'function', function: { name: 'mutate_roots', arguments: '{}' } }] } }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Isolated.' } }] })
  }

  await AgentRunner.run(
    child,
    [{ role: 'user', content: 'Mutate child roots' }],
    { model: 'test', stream: false, workspacePath: wsDir, accessMode: 'automatic', requestId: 'child-iso' },
    () => {},
    undefined,
    parentBoard
  )

  assert.ok(capturedChildBoard)
  const childRoots = capturedChildBoard.getArtifact('allowedExternalReadRoots')
  assert.ok(childRoots instanceof Set)
  assert.notEqual(childRoots, parentRoots)
  assert.equal(childRoots.has('/child/only/root'), true)
  assert.equal(parentRoots.has('/child/only/root'), false)
  assert.deepEqual([...parentRoots], [realSkillDir])
})

test('explorer, reviewer, and worker subagents strip skill and extension meta-tools', async t => {
  const { Blackboard, SubagentManager, SpawnAgentTool, ToolBase } = loadBundle()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-strip-meta-tools-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  class StubTool extends ToolBase {
    constructor(toolName, mutates = false) {
      super()
      this._name = toolName
      this._mutates = mutates
    }
    get name() { return this._name }
    get description() { return `Stub ${this._name}` }
    get parameters() { return {} }
    getExecutionPolicy() { return { mutates: this._mutates, parallelSafe: false, cacheable: false } }
    async execute() { return { success: true, formattedContent: 'ok' } }
  }

  const strippedNames = [
    'ask_user',
    'update_plan',
    'plugin_manager',
    'manage_mcp',
    'install_skill',
    'save_skill',
    'search_skills',
    'load_skill',
    'search_tools'
  ]
  const parentTools = [
    new StubTool('read_file', false),
    ...strippedNames.map(name => new StubTool(name, false))
  ]

  const originalFetch = global.fetch
  t.after(() => { global.fetch = originalFetch })

  const seenToolsByRole = {}
  for (const role of ['explorer', 'reviewer', 'worker']) {
    let capturedTools = []
    global.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'))
      capturedTools = (body.tools || []).map(tool => tool.function?.name)
      return Response.json({ choices: [{ message: { content: `${role} done.` } }] })
    }

    const manager = new SubagentManager()
    const board = new Blackboard()
    board.setArtifact('config', { model: 'test', stream: false, workspacePath: dir, requestId: `root-${role}` }, false)
    board.setArtifact('rootAgentRunId', `root-${role}`, false)
    board.setArtifact('parentAgentTools', parentTools, false)

    const result = await new SpawnAgentTool(manager).execute(
      JSON.stringify({ task: `Check tools for ${role}`, role, use_worktree: false, wait: true }),
      board
    )
    assert.equal(result.error, false)
    seenToolsByRole[role] = capturedTools
  }

  for (const role of ['explorer', 'reviewer', 'worker']) {
    assert.ok(seenToolsByRole[role].includes('read_file'), `${role} should keep read_file`)
    for (const forbidden of strippedNames) {
      assert.equal(
        seenToolsByRole[role].includes(forbidden),
        false,
        `${role} must not receive stripped tool ${forbidden}, got: ${JSON.stringify(seenToolsByRole[role])}`
      )
    }
  }
})
