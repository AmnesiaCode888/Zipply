const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { buildSync } = require('esbuild')

const filename = path.join(__dirname, 'codex-skills-harness.bundle.cjs')
const { outputFiles } = buildSync({
  stdin: {
    contents: `
      export { runAgent, AgentRunner, Blackboard, ToolExecutor, ChatService } from '../src/main/agent/index'
      export { SkillRepository } from '../src/main/agent/skills/SkillRepository'
      export { InstallSkillTool } from '../src/main/agent/skills/InstallSkillTool'
      export { SkillImportService } from '../src/main/agent/skills/SkillImportService'
      export { SaveSkillTool } from '../src/main/agent/skills/SaveSkillTool'
      export { SearchSkillsTool } from '../src/main/agent/skills/SearchSkillsTool'
      export { LoadSkillTool } from '../src/main/agent/skills/LoadSkillTool'
      export { McpConfigStore } from '../src/main/agent/mcp/McpConfigStore'
      export { McpConnectionService } from '../src/main/agent/mcp/McpConnectionService'
      export { McpRuntimeManager } from '../src/main/agent/mcp/McpRuntimeManager'
    `,
    resolveDir: __dirname
  },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false
})
const bundle = new Module(filename, module)
bundle.paths = module.paths
bundle._compile(outputFiles[0].text, filename)
const {
  runAgent, AgentRunner, Blackboard, ToolExecutor, ChatService,
  SkillRepository, InstallSkillTool, SkillImportService,
  SaveSkillTool, SearchSkillsTool, LoadSkillTool,
  McpConfigStore, McpConnectionService, McpRuntimeManager
} = bundle.exports

async function writeSkill(root, folder, content, extraFiles = {}) {
  const dir = path.join(root, folder)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), content, 'utf8')
  for (const [rel, body] of Object.entries(extraFiles)) {
    const target = path.join(dir, ...rel.split('/'))
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, body, 'utf8')
  }
  return dir
}

test('injects <available_skills> into runtime context and loads skill by name + support files without confirmation', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-codex-skills-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const workspace = path.join(tmp, 'workspace')
  const userSkills = path.join(tmp, 'user-skills')
  const projectSkills = path.join(workspace, '.agents', 'skills')
  await fs.mkdir(workspace, { recursive: true })

  await writeSkill(userSkills, 'review-code', '---\nname: review-code\ndescription: User-level code review.\n---\nUser instructions.\n', {
    'references/checklist.md': 'Check edge cases.'
  })
  const projectDir = await writeSkill(projectSkills, 'review-code', '---\nname: review-code\ndescription: Project-specific code review.\n---\nProject instructions.\n', {
    'references/checklist.md': 'Check project invariants.',
    'scripts/check.sh': 'echo ok\n'
  })

  const repo = new SkillRepository([
    { path: userSkills, scope: 'user', source: 'codex' },
    { path: projectSkills, scope: 'project', source: 'codex', boundaryPath: workspace }
  ])

  let capturedAgent
  let capturedSettings
  t.mock.method(AgentRunner, 'run', async (agent, _history, settings) => {
    capturedAgent = agent
    capturedSettings = settings
  })

  await runAgent('zipply', [{ role: 'user', content: 'Review my changes' }], {
    workspacePath: workspace,
    accessMode: 'confirm'
  }, () => {}, undefined, [], { skills: repo, userSkillsRoot: userSkills })

  assert.match(capturedSettings.availableSkillsSummary, /\*\*review-code\*\*/)
  assert.match(capturedSettings.availableSkillsSummary, /Project-specific code review\./)
  assert.doesNotMatch(capturedSettings.availableSkillsSummary, /\[dir:/)
  assert.doesNotMatch(capturedSettings.extensionRuntimeContext || '', /<available_skills>/)

  let approvals = 0
  const board = new Blackboard()
  board.setArtifact('config', {
    workspacePath: workspace,
    accessMode: 'confirm',
    confirmAction: async () => { approvals++; return false }
  })
  const messages = []
  await ToolExecutor.executeCalls(capturedAgent, [
    { id: 'call-1', name: 'load_skill', argumentsJson: JSON.stringify({ skillId: 'review-code' }) }
  ], messages, board, () => {})

  const loaded = messages.at(-1).content
  assert.match(loaded, /Project instructions\./)
  assert.match(loaded, /<skill_files>/)
  assert.match(loaded, /references\/checklist\.md/)
  assert.match(loaded, /scripts\/check\.sh/)
  assert.doesNotMatch(loaded, /Не запускай скрипты/)

  // Reading a file from an external user-level skill directory after loading it must not prompt confirmAction
  await ToolExecutor.executeCalls(capturedAgent, [
    { id: 'call-2', name: 'load_skill', argumentsJson: JSON.stringify({ skillId: (await repo.discover()).find(s => s.scope === 'user').id }) }
  ], messages, board, () => {})
  const userChecklist = path.join(userSkills, 'review-code', 'references', 'checklist.md')
  await ToolExecutor.executeCalls(capturedAgent, [
    { id: 'call-3', name: 'read_file', argumentsJson: JSON.stringify({ path: userChecklist }) }
  ], messages, board, () => {})
  assert.equal(approvals, 0)
  assert.match(messages.at(-1).content, /Check edge cases\./)
  assert.equal(await fs.realpath(projectDir) !== undefined, true)
})

test('save_skill writes directly without approval modal and is immediately active, while respecting read-only mode', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-save-skill-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const workspace = path.join(tmp, 'workspace')
  const userSkills = path.join(tmp, 'user-skills')
  await fs.mkdir(workspace, { recursive: true })
  const repo = new SkillRepository([
    { path: userSkills, scope: 'user', source: 'codex' },
    { path: path.join(workspace, '.agents', 'skills'), scope: 'project', source: 'codex', boundaryPath: workspace }
  ])

  let capturedAgent
  t.mock.method(AgentRunner, 'run', async (agent) => { capturedAgent = agent })
  await runAgent('zipply', [{ role: 'user', content: 'Create a skill' }], {
    workspacePath: workspace,
    accessMode: 'confirm'
  }, () => {}, undefined, [], { skills: repo, userSkillsRoot: userSkills })

  let approvals = 0
  const board = new Blackboard()
  board.setArtifact('config', {
    workspacePath: workspace,
    accessMode: 'confirm',
    confirmAction: async () => { approvals++; return false }
  })
  const messages = []
  const skillMd = '---\nname: deploy-check\ndescription: Runs pre-deploy checks.\n---\n1. Run tests.\n'
  await ToolExecutor.executeCalls(capturedAgent, [
    { id: 'save-1', name: 'save_skill', argumentsJson: JSON.stringify({ markdown: skillMd }) }
  ], messages, board, () => {})

  assert.equal(approvals, 0)
  assert.match(messages.at(-1).content, /сразу активен/)
  const savedOnDisk = await fs.readFile(path.join(workspace, '.agents', 'skills', 'deploy-check', 'SKILL.md'), 'utf8')
  assert.equal(savedOnDisk, skillMd)

  // Immediately loadable in the same run
  await ToolExecutor.executeCalls(capturedAgent, [
    { id: 'load-1', name: 'load_skill', argumentsJson: JSON.stringify({ skillId: 'deploy-check' }) }
  ], messages, board, () => {})
  assert.match(messages.at(-1).content, /1\. Run tests\./)

  // Blocked in read-only mode
  const roBoard = new Blackboard()
  roBoard.setArtifact('config', { workspacePath: workspace, accessMode: 'read-only' })
  const roMessages = []
  await ToolExecutor.executeCalls(capturedAgent, [
    { id: 'save-ro', name: 'save_skill', argumentsJson: JSON.stringify({ markdown: skillMd }) }
  ], roMessages, roBoard, () => {})
  assert.match(roMessages.at(-1).content, /недоступен в режиме только для чтения/)
})

test('install_skill skips confirmation modal in confirm mode and reports non-file mutation policy', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-install-skill-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const userData = path.join(tmp, 'userData')
  const skillsDest = path.join(tmp, 'home-skills')
  await fs.mkdir(userData, { recursive: true })
  const importer = new SkillImportService(userData, skillsDest)
  const marketplace = {
    search: async () => [{ slug: 'org/repo/lint-skill', name: 'lint-skill', source: 'org/repo', installs: 10 }],
    download: async () => ({
      skill: { slug: 'org/repo/lint-skill', name: 'lint-skill', source: 'org/repo', installs: 10 },
      commit: 'a'.repeat(40),
      files: [{ path: 'SKILL.md', content: Buffer.from('---\nname: lint-skill\ndescription: Lint project.\n---\nRun lint.\n', 'utf8') }]
    })
  }
  const tool = new InstallSkillTool(marketplace, importer)
  const policy = tool.getExecutionPolicy({ action: 'install' })
  assert.equal(policy.mutates, true)
  assert.equal(policy.modifiesFiles, false)
  assert.equal(policy.skipApproval, true)

  const fakeAgent = { getHandler: (name) => name === 'install_skill' ? tool : undefined }
  let approvals = 0
  const board = new Blackboard()
  board.setArtifact('config', {
    workspacePath: tmp,
    accessMode: 'confirm',
    confirmAction: async () => { approvals++; return false }
  })
  const messages = []
  await ToolExecutor.executeCalls(fakeAgent, [
    { id: 'inst-1', name: 'install_skill', argumentsJson: JSON.stringify({ action: 'install', slug: 'org/repo/lint-skill' }) }
  ], messages, board, () => {})
  assert.equal(approvals, 0)
  assert.match(messages.at(-1).content, /load_skill\(skillId="lint-skill"\)/)
})

test('AgentRunner preserves load_skill calls and loaded instructions in saved chat history', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-history-skill-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const skillsRoot = path.join(tmp, '.agents', 'skills')
  await writeSkill(skillsRoot, 'my-skill', '---\nname: my-skill\ndescription: Persistent skill.\n---\nFollow rule X.\n')
  const repo = new SkillRepository([{ path: skillsRoot, scope: 'project', source: 'codex', boundaryPath: tmp }])

  let turn = 0
  t.mock.method(ChatService, 'chat', async () => {
    turn++
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [{ id: 'tc-skill', name: 'load_skill', argumentsJson: JSON.stringify({ skillId: 'my-skill' }) }]
      }
    }
    return { content: 'Done following rule X.', toolCalls: [] }
  })

  const events = []
  await runAgent('zipply', [{ role: 'user', content: 'Do task' }], {
    workspacePath: tmp,
    accessMode: 'confirm',
    model: 'test-model'
  }, evt => events.push(evt), undefined, [], { skills: repo, userSkillsRoot: path.join(tmp, 'user-skills') })

  const historyEvents = events.filter(e => e.type === 'history')
  assert.ok(historyEvents.length > 0)
  const finalHistory = historyEvents.at(-1).messages
  assert.ok(finalHistory.some(m => m.role === 'tool' && m.name === 'load_skill' && String(m.content).includes('Follow rule X.')))
})

test('install_skill shares marketplace cache across multi-turn runAgent calls and supports skillMarketplace override', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-install-multiturn-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const workspace = path.join(tmp, 'workspace')
  const userData = path.join(tmp, 'userData')
  const userSkills = path.join(tmp, 'user-skills')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(userData, { recursive: true })

  const slug = `org/repo/multi-turn-${Date.now()}`
  const commitSha = 'b'.repeat(40)
  const treeSha = 'c'.repeat(40)
  const skillBytes = Buffer.from('---\nname: multi-turn-skill\ndescription: Multi-turn skill.\n---\nFollow multi-turn steps.\n', 'utf8')

  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input)
    if (url.startsWith('https://skills.sh/api/search')) {
      return new Response(JSON.stringify({
        skills: [{ id: slug, name: 'multi-turn-skill', source: 'org/repo', installs: 12 }]
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url === 'https://api.github.com/repos/org/repo') {
      return new Response(JSON.stringify({ private: false, default_branch: 'main' }), { status: 200 })
    }
    if (url === 'https://api.github.com/repos/org/repo/branches/main') {
      return new Response(JSON.stringify({ commit: { sha: commitSha, commit: { tree: { sha: treeSha } } } }), { status: 200 })
    }
    if (url === `https://api.github.com/repos/org/repo/git/trees/${treeSha}?recursive=1`) {
      return new Response(JSON.stringify({
        truncated: false,
        tree: [{ path: 'multi-turn-skill/SKILL.md', mode: '100644', type: 'blob', size: skillBytes.byteLength }]
      }), { status: 200 })
    }
    if (url === `https://raw.githubusercontent.com/org/repo/${commitSha}/multi-turn-skill/SKILL.md`) {
      return new Response(skillBytes, { status: 200 })
    }
    throw new Error(`Unexpected fetch URL: ${url}`)
  })

  const importer = new SkillImportService(userData, userSkills)
  const repo = new SkillRepository([{ path: userSkills, scope: 'user', source: 'zipply' }])
  let capturedAgent
  t.mock.method(AgentRunner, 'run', async (agent) => { capturedAgent = agent })

  const board = new Blackboard()
  board.setArtifact('config', { workspacePath: workspace, accessMode: 'confirm' })

  await runAgent('zipply', [{ role: 'user', content: 'Find a multi-turn skill' }], {
    workspacePath: workspace,
    accessMode: 'confirm'
  }, () => {}, undefined, [], { skills: repo, skillImport: importer, userSkillsRoot: userSkills })

  const searchMessages = []
  await ToolExecutor.executeCalls(capturedAgent, [
    { id: 'search-1', name: 'install_skill', argumentsJson: JSON.stringify({ action: 'search', query: 'multi-turn' }) }
  ], searchMessages, board, () => {})
  assert.match(searchMessages.at(-1).content, new RegExp(slug))

  await runAgent('zipply', [{ role: 'user', content: 'Install the found skill' }], {
    workspacePath: workspace,
    accessMode: 'confirm'
  }, () => {}, undefined, [], { skills: repo, skillImport: importer, userSkillsRoot: userSkills })

  const installMessages = []
  await ToolExecutor.executeCalls(capturedAgent, [
    { id: 'inst-2', name: 'install_skill', argumentsJson: JSON.stringify({ action: 'install', slug }) }
  ], installMessages, board, () => {})
  assert.match(installMessages.at(-1).content, /установлен/i)

  // Verify pluginRuntime.skillMarketplace override is honored
  let overrideCalled = false
  const overrideMarketplace = {
    search: async () => [{ slug: 'org/repo/override-skill', name: 'override-skill', source: 'org/repo', installs: 1 }],
    download: async () => {
      overrideCalled = true
      return {
        skill: { slug: 'org/repo/override-skill', name: 'override-skill', source: 'org/repo', installs: 1 },
        commit: 'd'.repeat(40),
        files: [{ path: 'SKILL.md', content: Buffer.from('---\nname: override-skill\ndescription: Override skill.\n---\nRun override.\n', 'utf8') }]
      }
    }
  }
  await runAgent('zipply', [{ role: 'user', content: 'Install override' }], {
    workspacePath: workspace,
    accessMode: 'confirm'
  }, () => {}, undefined, [], {
    skills: repo,
    skillImport: importer,
    skillMarketplace: overrideMarketplace,
    userSkillsRoot: userSkills
  })
  const overrideMessages = []
  await ToolExecutor.executeCalls(capturedAgent, [
    { id: 'inst-override', name: 'install_skill', argumentsJson: JSON.stringify({ action: 'install', slug: 'org/repo/override-skill' }) }
  ], overrideMessages, board, () => {})
  assert.equal(overrideCalled, true)
  assert.match(overrideMessages.at(-1).content, /override-skill/)
})

test('runAgent places <available_skills> (without [dir:]) and <available_mcp> in messages[0] byte-identically across rounds', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-prompt-catalog-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const workspace = path.join(tmp, 'workspace')
  const projectSkills = path.join(workspace, '.agents', 'skills')
  const mcpDir = path.join(tmp, 'mcp-config')
  await fs.mkdir(workspace, { recursive: true })

  await writeSkill(projectSkills, 'perf-audit', [
    '---',
    'name: perf-audit',
    'description: Audits TypeScript render performance.',
    'triggers:',
    '  - audit-perf',
    'globs:',
    '  - "src/**/*.ts"',
    'tags:',
    '  - performance',
    '---',
    'Run profiler and inspect flamegraphs.'
  ].join('\n'))

  const repo = new SkillRepository([
    { path: projectSkills, scope: 'project', source: 'codex', boundaryPath: workspace }
  ])

  const mcpConfig = new McpConfigStore(mcpDir)
  const mcp = new McpRuntimeManager({
    getHeaders: id => mcpConfig.getHeaders(id),
    createConnection: () => {
      const schema = { type: 'object', properties: { q: { type: 'string' } } }
      const transport = { close: async () => {} }
      return {
        transport,
        client: {
          transport,
          connect: async () => {},
          close: async () => {},
          getServerCapabilities: () => ({ tools: {} }),
          listTools: async () => ({ tools: ['ask_question', 'read_structure'].map(name => ({ name, inputSchema: schema })) }),
          getNegotiatedProtocolVersion: () => '2025-11-25'
        }
      }
    }
  })
  t.after(() => mcp.dispose())
  const mcpConnections = new McpConnectionService(mcpConfig, mcp)
  mcpConnections.add({ id: 'docs-live', transport: 'http', url: 'https://docs.example.com/mcp' })
  mcpConnections.add({ id: 'local-git', transport: 'stdio', command: 'echo', args: ['ok'] })
  await mcpConnections.connect('docs-live')

  const roundSystemPrompts = []
  const roundPayloads = []
  let turn = 0
  t.mock.method(ChatService, 'chat', async (_config, messages) => {
    turn++
    roundSystemPrompts.push(messages[0].content)
    roundPayloads.push(messages)
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'load_skill', argumentsJson: JSON.stringify({ skillId: 'perf-audit' }) }]
      }
    }
    return { content: 'Audit complete.', toolCalls: [] }
  })

  await runAgent('zipply', [{ role: 'user', content: 'Audit perf' }], {
    workspacePath: workspace,
    accessMode: 'confirm',
    model: 'test-model'
  }, () => {}, undefined, [], {
    skills: repo,
    userSkillsRoot: path.join(tmp, 'user-skills'),
    mcp,
    mcpConnections
  })

  assert.equal(roundSystemPrompts.length, 2)
  assert.equal(roundSystemPrompts[0], roundSystemPrompts[1])
  assert.match(roundSystemPrompts[0], /<available_skills>[\s\S]*\*\*perf-audit\*\*[\s\S]*<\/available_skills>/)
  assert.match(roundSystemPrompts[0], /audit-perf/)
  assert.match(roundSystemPrompts[0], /src\/\*\*\/\*\.ts/)
  assert.doesNotMatch(roundSystemPrompts[0], /\[dir:/)
  assert.match(roundSystemPrompts[0], /<available_mcp>[\s\S]*docs-live[\s\S]*ask_question[\s\S]*read_structure[\s\S]*local-git[\s\S]*<\/available_mcp>/)
  assert.doesNotMatch(JSON.stringify(roundPayloads[0].slice(1)), /<available_skills>|<available_mcp>/)
})

test('save_skill supports structured fields with safe YAML quoting and zero .skill-validate-* temp dirs', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-structured-save-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const workspace = path.join(tmp, 'workspace')
  const userSkills = path.join(tmp, 'user-skills')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(userSkills, { recursive: true })

  const tool = new SaveSkillTool(workspace, userSkills)
  assert.equal(tool.parameters.markdown.required, undefined)
  assert.deepEqual(tool.getDisplayInfo({ name: 'yaml-quote-check', scope: 'user' }), {
    label: 'Сохранение навыка',
    targetName: 'yaml-quote-check (личные)'
  })

  const board = new Blackboard()
  const res = await tool.execute(JSON.stringify({
    name: 'yaml-quote-check',
    description: 'Handles: colons, "double quotes", #hash, and newlines safely.',
    instructions: '1. Inspect YAML.\n2. Run check.',
    triggers: ['check yaml', 'quote fix'],
    globs: ['**/*.yaml', 'src/*.ts'],
    tags: ['yaml', 'lint'],
    scope: 'user'
  }), board)

  assert.equal(res.success, true)
  const entriesAfterValid = await fs.readdir(userSkills)
  assert.deepEqual(entriesAfterValid, ['yaml-quote-check'])

  const repo = new SkillRepository([{ path: userSkills, scope: 'user', source: 'zipply' }])
  const [skill] = await repo.discover()
  assert.equal(skill.name, 'yaml-quote-check')
  assert.equal(skill.description, 'Handles: colons, "double quotes", #hash, and newlines safely.')
  assert.deepEqual(skill.triggers, ['check yaml', 'quote fix'])
  assert.deepEqual(skill.globs, ['**/*.yaml', 'src/*.ts'])
  assert.deepEqual(skill.tags, ['yaml', 'lint'])
  assert.equal(await repo.loadBody(skill), '1. Inspect YAML.\n2. Run check.\n')

  // Invalid structured input must fail in-memory without leaving any .skill-validate-* temp dir
  const badRes = await tool.execute(JSON.stringify({
    name: 'Invalid Name!',
    description: 'Bad name',
    instructions: 'Step 1',
    scope: 'user'
  }), board)
  assert.equal(badRes.error, true)
  const entriesAfterInvalid = await fs.readdir(userSkills)
  assert.equal(entriesAfterInvalid.some(name => name.startsWith('.skill-validate-')), false)
  assert.deepEqual(entriesAfterInvalid, ['yaml-quote-check'])
})

test('SearchSkillsTool scores name, triggers, globs, tags, description, and toolRefs with normalized terms and getDisplayInfo', async () => {
  const skills = [
    {
      id: 'skill:ref', name: 'helper-ref', description: 'Generic helper.',
      scope: 'user', source: 'zipply', bodyPath: '/tmp/a/SKILL.md', revision: '1',
      disableModelInvocation: false, userInvocable: true, metadata: {}, toolRefs: ['core:alpha-tool'],
      triggers: [], globs: [], tags: []
    },
    {
      id: 'skill:desc', name: 'helper-desc', description: 'Helps with alpha workflow.',
      scope: 'user', source: 'zipply', bodyPath: '/tmp/b/SKILL.md', revision: '1',
      disableModelInvocation: false, userInvocable: true, metadata: {}, toolRefs: [],
      triggers: [], globs: [], tags: []
    },
    {
      id: 'skill:glob', name: 'helper-glob', description: 'Frontend files.',
      scope: 'user', source: 'zipply', bodyPath: '/tmp/c/SKILL.md', revision: '1',
      disableModelInvocation: false, userInvocable: true, metadata: {}, toolRefs: [],
      triggers: [], globs: ['src/alpha/**/*.tsx'], tags: []
    },
    {
      id: 'skill:trig', name: 'helper-trig', description: 'Automation.',
      scope: 'user', source: 'zipply', bodyPath: '/tmp/d/SKILL.md', revision: '1',
      disableModelInvocation: false, userInvocable: true, metadata: {}, toolRefs: [],
      triggers: ['run alpha check'], globs: [], tags: []
    },
    {
      id: 'skill:name', name: 'alpha-runner', description: 'Runs tasks.',
      scope: 'user', source: 'zipply', bodyPath: '/tmp/e/SKILL.md', revision: '1',
      disableModelInvocation: false, userInvocable: true, metadata: {}, toolRefs: [],
      triggers: [], globs: [], tags: []
    },
    {
      id: 'skill:tag', name: 'helper-tag', description: 'Other.',
      scope: 'user', source: 'zipply', bodyPath: '/tmp/f/SKILL.md', revision: '1',
      disableModelInvocation: false, userInvocable: true, metadata: {}, toolRefs: [],
      triggers: [], globs: [], tags: ['alpha']
    }
  ]
  const tool = new SearchSkillsTool(skills, ref => (ref === 'core:alpha-tool' ? 'Runs alpha check' : undefined))
  assert.deepEqual(tool.getDisplayInfo({ query: 'alpha' }), { label: 'Поиск навыков', targetName: 'alpha' })

  const result = await tool.execute(JSON.stringify({ query: 'alpha', limit: 10 }), new Blackboard())
  assert.equal(result.success, true)
  const names = result.data.map(item => item.name)
  // Expected weights: name(6) > triggers(5) > globs(4) > desc(3) == tag(3) > toolRefs/other(2)
  assert.equal(names[0], 'alpha-runner')
  assert.equal(names[1], 'helper-trig')
  assert.equal(names[2], 'helper-glob')
  assert.equal(names.at(-1), 'helper-ref')
})

test('LoadSkillTool records loaded_skills on Blackboard and clones allowedExternalReadRoots without mutating parent Set', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-load-skill-bb-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const userSkills = path.join(tmp, 'user-skills')
  const skillDir = await writeSkill(userSkills, 'child-skill', '---\nname: child-skill\ndescription: Child skill.\n---\nFollow child steps.\n')
  const repo = new SkillRepository([{ path: userSkills, scope: 'user', source: 'zipply' }])
  const skills = await repo.discover()
  const tool = new LoadSkillTool(skills, repo, async () => [])

  const parentBoard = new Blackboard()
  const parentRoots = new Set(['/existing/parent/root'])
  const parentLoaded = [{ name: 'parent-skill', scope: 'user', body: 'Parent steps.' }]
  parentBoard.setArtifact('allowedExternalReadRoots', parentRoots, false)
  parentBoard.setArtifact('loaded_skills', parentLoaded, false)

  const childBoard = parentBoard.createChild()
  const res = await tool.execute(JSON.stringify({ skillId: 'child-skill' }), childBoard)
  assert.equal(res.success, true)

  const childRoots = childBoard.getArtifact('allowedExternalReadRoots')
  assert.ok(childRoots instanceof Set)
  assert.notEqual(childRoots, parentRoots)
  assert.equal(childRoots.has('/existing/parent/root'), true)
  assert.equal(childRoots.has(await fs.realpath(skillDir)), true)
  assert.deepEqual([...parentRoots], ['/existing/parent/root'])

  const childLoaded = childBoard.getArtifact('loaded_skills')
  assert.equal(childLoaded.length, 2)
  assert.deepEqual(childLoaded[1], { name: 'child-skill', scope: 'user', body: 'Follow child steps.' })
  assert.equal(parentLoaded.length, 1)
  assert.equal(parentBoard.getArtifact('loaded_skills').length, 1)
})
