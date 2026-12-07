const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external', loader: { '.svg': 'dataurl' } })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('legacy automatic and new unrestricted access settings both load without migration loss', () => {
  const { loadSettings } = load('src/renderer/src/services/settingsService.ts')
  const previousWindow = global.window
  const previousStorage = global.localStorage
  const values = new Map()
  global.window = { api: { secrets: { get: () => ({ value: '' }), set: () => ({ ok: true }) } } }
  global.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  try {
    assert.equal(loadSettings().accessMode, 'confirm')
    values.set('zipply_app_settings_v1', JSON.stringify({ accessMode: 'automatic' }))
    assert.equal(loadSettings().accessMode, 'automatic')
    values.set('zipply_app_settings_v1', JSON.stringify({ accessMode: 'unrestricted' }))
    assert.equal(loadSettings().accessMode, 'unrestricted')
  } finally {
    global.window = previousWindow
    global.localStorage = previousStorage
  }
})

test('automatic confirms recognized risky commands while unrestricted executes them directly', async () => {
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  for (const [accessMode, shouldAsk, shouldExecute] of [
    ['automatic', true, false],
    ['unrestricted', false, true]
  ]) {
    let asked = false
    let executed = false
    const tool = {
      name: 'terminal',
      validate: () => null,
      getExecutionPolicy: () => ({ mutates: true, cacheable: false, parallelSafe: false, domain: 'shell' }),
      getCommandSpec: args => ({ command: args.command, sandboxed: true }),
      execute: async () => { executed = true; return { formattedContent: 'command ran' } }
    }
    const board = new Blackboard()
    board.setArtifact('config', { accessMode, workspacePath: process.cwd(), confirmAction: async () => { asked = true; return false } })
    const messages = []
    await ToolExecutor.executeCalls({ getHandler: name => name === 'terminal' ? tool : undefined }, [
      { id: accessMode, name: 'terminal', argumentsJson: JSON.stringify({ command: 'git push' }) }
    ], messages, board, () => {})
    assert.equal(asked, shouldAsk, `${accessMode} confirmation request`)
    assert.equal(executed, shouldExecute, `${accessMode} command execution`)
  }
})

test('unrestricted reads external files without confirmation while automatic still asks', async () => {
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-external-access-'))
  const workspace = path.join(root, 'workspace')
  const outside = path.join(root, 'outside.txt')
  const outside2 = path.join(root, 'outside2.txt')
  await fs.mkdir(workspace)
  await fs.writeFile(outside, 'external')
  await fs.writeFile(outside2, 'external-2')
  let approvals = 0
  let executed = 0
  const tool = {
    name: 'read_file',
    validate: () => null,
    getExecutionPolicy: () => ({ mutates: false, cacheable: false, parallelSafe: false, domain: 'read' }),
    getTargetPaths: args => Array.isArray(args.paths)
      ? args.paths.map(p => ({ path: p, mode: 'read' }))
      : [{ path: args.path, mode: 'read' }],
    execute: async () => { executed++; return { formattedContent: 'read', success: true } }
  }
  try {
    const board = new Blackboard()
    board.setArtifact('config', { accessMode: 'unrestricted', workspacePath: workspace, confirmAction: async () => { approvals++; return true } })
    await ToolExecutor.executeCalls({ getHandler: name => name === 'read_file' ? tool : undefined }, [
      { id: 'outside', name: 'read_file', argumentsJson: JSON.stringify({ path: outside }) },
      { id: 'outside-batch', name: 'read_file', argumentsJson: JSON.stringify({ paths: [outside, outside2] }) }
    ], [], board, () => {})
    assert.equal(approvals, 0)
    assert.equal(executed, 2)

    board.setArtifact('config', { accessMode: 'automatic', workspacePath: workspace, confirmAction: async () => { approvals++; return true } })
    await ToolExecutor.executeCalls({ getHandler: name => name === 'read_file' ? tool : undefined }, [
      { id: 'outside-auto', name: 'read_file', argumentsJson: JSON.stringify({ path: outside }) }
    ], [], board, () => {})
    assert.equal(approvals, 1)
    assert.equal(executed, 3)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('StageMessageTool attaches external files without confirmation in unrestricted mode', async () => {
  const { StageMessageTool } = load('src/main/agent/tools/StageMessageTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-stage-unrestricted-'))
  const workspace = path.join(root, 'workspace')
  const outside = path.join(root, 'outside.txt')
  await fs.mkdir(workspace)
  await fs.writeFile(outside, 'attachment-data')
  let approvals = 0
  try {
    const board = new Blackboard()
    board.setArtifact('config', {
      accessMode: 'unrestricted',
      workspacePath: workspace,
      confirmAction: async () => { approvals++; return false }
    })
    const tool = new StageMessageTool()
    const res = await tool.execute(
      JSON.stringify({ action: 'attach', target: 'reply', attachments: [outside] }),
      board
    )
    assert.equal(res.error, undefined)
    assert.equal(approvals, 0)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('write_file approval request uses compact summary without dumping file content', async () => {
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-compact-approval-'))
  let askedAction = null
  const longContent = Array.from({ length: 25 }, (_, i) => `<Line>${i}</Line>`).join('\n')
  const tool = {
    name: 'write_file',
    validate: () => null,
    getExecutionPolicy: () => ({ domain: 'edit', mutates: true, parallelSafe: false, cacheable: false, modifiesFiles: true }),
    getTargetPaths: args => [{ path: args.path, isFile: true, isMutation: true }],
    execute: async () => ({ formattedContent: 'ok', success: true })
  }
  try {
    const board = new Blackboard()
    board.setArtifact('config', {
      accessMode: 'confirm',
      workspacePath: root,
      confirmAction: async action => { askedAction = action; return false }
    })
    await ToolExecutor.executeCalls({ getHandler: name => name === 'write_file' ? tool : undefined }, [
      { id: 'wf-1', name: 'write_file', argumentsJson: JSON.stringify({ path: 'ReminderBot/ReminderBot.csproj', content: longContent }) }
    ], [], board, () => {})

    assert.equal(askedAction?.kind, 'file')
    assert.equal(askedAction?.command, 'Запись файла')
    assert.equal(askedAction?.target, path.join('ReminderBot', 'ReminderBot.csproj'))
    assert.match(askedAction?.details || '', /25 стр\./)
    assert.equal((askedAction?.details || '').includes('<Line>'), false)
    assert.equal((askedAction?.details || '').includes('"content"'), false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('unrestricted executes shell commands with external paths or external cwd without confirmation', async () => {
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-unrestricted-cmd-'))
  const ws = path.join(root, 'ws')
  const outside = path.join(root, 'outside')
  await fs.mkdir(ws)
  await fs.mkdir(outside)
  let asked = 0
  let executed = 0
  const tool = {
    name: 'terminal',
    validate: () => null,
    getExecutionPolicy: () => ({ mutates: true, cacheable: false, parallelSafe: false, domain: 'shell' }),
    getCommandSpec: args => ({ command: args.command, cwd: args.cwd }),
    execute: async () => { executed++; return { formattedContent: 'ok', success: true } }
  }
  try {
    const board = new Blackboard()
    board.setArtifact('config', {
      accessMode: 'unrestricted',
      workspacePath: ws,
      confirmAction: async () => { asked++; return false }
    })
    await ToolExecutor.executeCalls({ getHandler: name => name === 'terminal' ? tool : undefined }, [
      { id: 'u1', name: 'terminal', argumentsJson: JSON.stringify({ command: `cat "${outside}"`, cwd: outside }) }
    ], [], board, () => {})
    assert.equal(asked, 0)
    assert.equal(executed, 1)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('ProjectRulesLoader does not ask confirmation for ancestor rules in unrestricted mode', async (t) => {
  const { ProjectRulesLoader } = load('src/main/agent/core/ProjectRulesLoader.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-unrestricted-rules-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const sub = path.join(root, 'apps', 'web')
  await fs.mkdir(path.join(root, '.git'), { recursive: true })
  await fs.mkdir(sub, { recursive: true })
  await fs.writeFile(path.join(root, 'AGENTS.md'), 'Root rule', 'utf8')

  let asked = 0
  const session = await ProjectRulesLoader.loadInitial(sub, new Blackboard(), {
    workspacePath: sub,
    accessMode: 'unrestricted',
    confirmAction: async () => { asked++; return true }
  })
  assert.equal(asked, 0)
  assert.match(session.initialPrompt, /Root rule/)
})

