const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '../src/main/agent')
const bundle = new Module(path.resolve(__dirname, 'message-prompt.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({ stdin: {
  contents: 'export * from "./index.ts"\nexport * from "./core/PromptProviders.ts"\nexport * from "./core/RunAccess.ts"',
  resolveDir: root
}, write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs' }).outputFiles[0].text, bundle.filename)
const { ZipplyAgent, AgentRunner, ToolExecutor, OutputStyleProvider, Blackboard, updateAccessMode } = bundle.exports

test('stage_message distinguishes a title from a chat update within the full schema budget', t => {
  const agent = new ZipplyAgent()
  const defs = ToolExecutor.buildToolDefs(agent)
  const size = JSON.stringify(defs).length
  t.diagnostic('Full built-in tool definitions ' + size + ' chars')
  assert.ok(size < 9500)
  const { description, parameters } = defs.find(d => d.function.name === 'stage_message').function
  assert.match(description, /start: title/)
  assert.match(description, /message: chat update/)
  assert.match(description, /finish: optional/)
  assert.match(description, /attach: paths/)
  assert.deepEqual(parameters.required, ['action'])
  assert.deepEqual(parameters.properties.action.enum, ['start', 'message', 'attach', 'finish'])
  assert.equal(parameters.properties.message.maxLength, 4000)
  assert.equal(parameters.properties.previous_result.maxLength, 500)
  assert.equal(parameters.properties.attachments.maxItems, 10)
  const tool = agent.getHandler('stage_message')
  const args = { action: 'message', message: 'x'.repeat(501) }
  assert.equal(tool.validate(JSON.stringify(args)), null)
  assert.match(tool.validate(JSON.stringify({ ...args, action: 'start' })), /500/)
  assert.match(tool.validate(JSON.stringify({ ...args, target: 'stage' })), /new_message/)
})

test('simple questions need no progress action and hidden tools never enter user-facing guidance', async () => {
  for (const context of [{ isSubagent: true }, { availableTools: new Set(['read_file']) }]) {
    assert.doesNotMatch(OutputStyleProvider.render(context), /stage_message|previous_result/)
  }
  const { requests, events } = await run('Сколько будет два плюс два?', false, [{ content: 'Четыре.' }])
  assert.equal(requests.length, 1)
  assert.match(requests[0].messages[0].content, /Answer simple questions directly/)
  assert.ok(!events.some(e => ['tool_start', 'stage_start', 'assistant_message'].includes(e.type)))
  assert.deepEqual(events.filter(e => e.type === 'answer_committed').map(e => e.content), ['Четыре.'])
})

async function attachmentFixture(t) {
  const tmp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'stage-version-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const workspacePath = path.join(tmp, 'workspace')
  const outside = path.join(tmp, 'outside.txt')
  await fs.mkdir(workspacePath)
  await fs.writeFile(outside, 'external')
  const config = { workspacePath, accessMode: 'confirm', confirmAction: async () => true }
  const board = new Blackboard()
  board.setArtifact('config', config)
  const tool = new ZipplyAgent().getHandler('stage_message')
  const attach = (attachments, signal) =>
    tool.execute(JSON.stringify({ action: 'message', attachments }), board, signal)
  return { workspacePath, outside, config, board, attach }
}

test('stage_message keeps private source versions aligned across repeated probes and external imports', async t => {
  const { workspacePath, outside, attach } = await attachmentFixture(t)
  const local = path.join(workspacePath, 'report.txt')
  await fs.writeFile(local, 'first')
  const uploads = path.join(workspacePath, '.zipply', 'uploads')
  const writes = t.mock.method(fs, 'writeFile')
  const uploadCount = () => writes.mock.calls.filter(({ arguments: [file] }) => path.dirname(file) === uploads).length
  const report = async () => {
    const result = await attach(['report.txt', './report.txt', outside])
    assert.equal(result.success, true, result.formattedContent)
    const control = result.data.stageControl
    assert.deepEqual(control.attachments.map(a => a.name), ['report.txt', 'outside.txt'])
    assert.equal(control.attachmentVersions.length, 2)
    assert.notEqual(control.attachmentVersions[0], control.attachmentVersions[1])
    for (const version of control.attachmentVersions) {
      assert.match(version, /^[a-f0-9]{64}$/)
      assert.ok(!JSON.stringify(result).includes(version))
    }
    assert.ok(!Object.hasOwn({ ...control }, 'attachmentVersions'))
    return control
  }
  const first = await report()
  const replay = await report()
  assert.notEqual(first.attachments[0].id, replay.attachments[0].id)
  assert.equal(first.attachments[1].path, replay.attachments[1].path)
  assert.equal(uploadCount(), 1)
  assert.equal((await fs.readdir(uploads)).length, 1)
  assert.deepEqual(first.attachmentVersions, replay.attachmentVersions)
  await fs.writeFile(local, 'later')
  await fs.utimes(local, 1600000000, 1600000000)
  const edited = await report()
  assert.notEqual(first.attachmentVersions[0], edited.attachmentVersions[0])
  assert.equal(first.attachmentVersions[1], edited.attachmentVersions[1])
  await fs.writeFile(outside, 'modified')
  const changedSource = await report()
  assert.notEqual(first.attachmentVersions[1], changedSource.attachmentVersions[1])
  assert.notEqual(first.attachments[1].path, changedSource.attachments[1].path)
  assert.equal(uploadCount(), 2)
  assert.equal((await fs.readdir(uploads)).length, 2)
})

test('stage_message repairs modified, missing and redirected uploads without overwriting existing files', async t => {
  const { workspacePath, outside, attach } = await attachmentFixture(t)
  const report = async () => {
    const result = await attach([outside])
    assert.equal(result.success, true, result.formattedContent)
    const control = result.data.stageControl
    return { copy: path.join(workspacePath, control.attachments[0].path), version: control.attachmentVersions[0] }
  }
  const original = await report()
  const stat = await fs.stat(original.copy)
  await fs.writeFile(original.copy, 'tampered')
  await fs.utimes(original.copy, stat.atime, stat.mtime)
  let repaired = await report()
  assert.notEqual(repaired.copy, original.copy)
  assert.notEqual(repaired.version, original.version)
  assert.equal(await fs.readFile(original.copy, 'utf8'), 'tampered')
  assert.equal(await fs.readFile(repaired.copy, 'utf8'), 'external')
  assert.deepEqual(await report(), repaired)
  // Simulate a lost file and a link outside the workspace without deleting files or requiring symlink privileges.
  const realpath = fs.realpath
  for (const missing of [true, false]) {
    const previous = repaired
    const check = t.mock.method(fs, 'realpath', async file => {
      if (file !== previous.copy) return realpath(file)
      if (missing) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return outside
    })
    repaired = await report()
    check.mock.restore()
    assert.notEqual(repaired.copy, previous.copy)
    assert.notEqual(repaired.version, previous.version)
    assert.deepEqual(await report(), repaired)
  }
  assert.equal((await fs.readdir(path.dirname(original.copy))).length, 4)
})

test('stage_message keeps imports scoped to a single workspace and board', async t => {
  const { workspacePath, outside, config, board, attach } = await attachmentFixture(t)
  const original = (await attach([outside])).data.stageControl.attachments[0]
  const next = new Blackboard(board)
  const tool = new ZipplyAgent().getHandler('stage_message')
  const otherBoard = await tool.execute(JSON.stringify({ action: 'attach', attachments: [outside] }), next)
  assert.notEqual(otherBoard.data.stageControl.attachments[0].path, original.path)
  config.workspacePath = path.join(path.dirname(workspacePath), 'workspace2')
  await fs.mkdir(config.workspacePath)
  const otherWorkspace = (await attach([outside])).data.stageControl.attachments[0]
  assert.notEqual(otherWorkspace.path, original.path)
  assert.equal(await fs.readFile(path.join(config.workspacePath, otherWorkspace.path), 'utf8'), 'external')
})

test('stage_message validates the saved image before reusing its path', async t => {
  const { workspacePath, outside, attach } = await attachmentFixture(t)
  const image = path.join(path.dirname(outside), 'tiny.png')
  await fs.writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'))
  const first = (await attach([image])).data.stageControl.attachments[0]
  assert.equal(first.kind, 'image')
  const saved = first.path
  first.path = '../changed-by-caller'
  assert.equal((await attach([image])).data.stageControl.attachments[0].path, saved)
  assert.equal((await fs.readdir(path.join(workspacePath, '.zipply', 'uploads'))).length, 1)
})

test('stage_message does not reuse an import after access is revoked or cancellation', async t => {
  const { workspacePath, outside, config, attach } = await attachmentFixture(t)
  updateAccessMode(config, 'unrestricted')
  assert.equal((await attach([outside])).success, true)
  updateAccessMode(config, 'confirm')
  config.confirmAction = t.mock.fn(async () => false)
  const reads = t.mock.method(fs, 'readFile')
  const denied = await attach([outside])
  assert.equal(denied.error, true)
  assert.equal(denied.data, undefined)
  assert.equal(config.confirmAction.mock.callCount(), 1)
  assert.equal(reads.mock.callCount(), 0)
  const cancelled = await attach([outside], AbortSignal.abort())
  assert.equal(cancelled.error, true)
  assert.equal(cancelled.data, undefined)
  assert.equal(config.confirmAction.mock.callCount(), 1)
  assert.equal((await fs.readdir(path.join(workspacePath, '.zipply', 'uploads'))).length, 1)
})

test('stage_message cancels a stale approval without remembering access or copying the file', async t => {
  const { workspacePath, outside, config, board, attach } = await attachmentFixture(t)
  for (const revoke of [false, true]) {
    const controller = new AbortController()
    let active
    config.confirmAction = async (_, signal) => {
      active = signal
      if (revoke) updateAccessMode(config, 'read-only')
      else controller.abort()
      return true
    }
    const result = await attach([outside], controller.signal)
    assert.equal(active.aborted, true)
    assert.equal(result.error, true)
    assert.match(result.formattedContent, /отменено/)
    assert.equal(result.data, undefined)
    assert.equal(board.getArtifact('allowedExternalReadPaths'), undefined)
    assert.deepEqual(await fs.readdir(workspacePath), [])
  }
})

test('stage_message stops after a cancelled header probe without a full read or another approval', async t => {
  const { workspacePath, outside, config, attach } = await attachmentFixture(t)
  await fs.writeFile(path.join(workspacePath, 'report.txt'), 'a'.repeat(70000))
  const controller = new AbortController()
  const original = fs.open
  let probes = 0
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await original(...args)
    if (path.basename(args[0]) === 'report.txt') {
      probes++
      controller.abort()
    }
    return handle
  })
  const reads = t.mock.method(fs, 'readFile')
  const confirm = t.mock.method(config, 'confirmAction')
  const result = await attach(['report.txt', outside], controller.signal)
  assert.equal(probes, 1)
  assert.equal(reads.mock.callCount(), 0)
  assert.equal(confirm.mock.callCount(), 0)
  assert.equal(result.error, true)
  assert.equal(result.data, undefined)
})

test('stage_message rechecks cancellation between approved external read and import', async t => {
  const { workspacePath, outside, board, attach } = await attachmentFixture(t)
  const controller = new AbortController()
  const original = fs.readFile
  t.mock.method(fs, 'readFile', async (file, options) => {
    const bytes = await original(file, options)
    if (path.basename(file) === 'outside.txt') controller.abort()
    return bytes
  })
  const result = await attach([outside], controller.signal)
  assert.equal(controller.signal.aborted, true)
  assert.equal(result.error, true)
  assert.match(result.formattedContent, /отменено/)
  assert.equal(result.data, undefined)
  assert.equal(board.getArtifact('allowedExternalReadPaths'), undefined)
  assert.deepEqual(await fs.readdir(workspacePath), [])
})

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const title = (id, message) => call(id, 'stage_message', { action: 'start', message })
const read = (id, path) => call(id, 'read_file', { path, limit: 30 })

async function run(goal, autoStages, replies) {
  const requests = [], events = []
  await AgentRunner.run(new ZipplyAgent(), [{ role: 'user', content: goal }], {
    model: 'test', workspacePath: root, accessMode: 'read-only', stream: false, maxAttempts: 1,
    harnessExperiments: { autoStages }, runLimits: { rounds: replies.length + 1 },
    requestTransport: async (_, init) => {
      const message = replies[requests.push(JSON.parse(init.body)) - 1]
      assert.ok(message, 'Unexpected extra model round')
      return Response.json({ choices: [{ message }] })
    }
  }, event => events.push(event))
  assert.equal(events.find(e => e.type === 'run_summary')?.summary.reason, 'completed')
  return { requests, events }
}

for (const autoStages of [false, true]) {
  test('a useful chat update accompanies the next read with no extra round, autoStages=' + autoStages, async () => {
    const update = 'Для заголовка разрешено 500 символов. Проверю, как он появляется в чате.'
    const answer = 'Заголовок открывает этап, а реплика появляется в чате отдельно.'
    const { requests, events } = await run('Как различаются заголовок этапа и реплика в чате?', autoStages, [
      { tool_calls: [...(autoStages ? [] : [title('t1', 'Смотрю параметры')]), read('r1', 'tools/StageMessageTool.ts')] },
      { tool_calls: [call('note', 'stage_message', { action: 'message', message: update }),
        ...(autoStages ? [] : [title('t2', 'Проверяю вывод')]), read('r2', 'core/RunStages.ts')] },
      { content: answer }
    ])
    assert.equal(requests.length, 3)
    const prompt = requests[0].messages[0].content
    assert.match(prompt, /stage_message with action="message"/)
    assert.match(prompt, /verified fact and next step/)
    assert.match(prompt, /next tool in the same batch/)
    assert.match(prompt, /paused, stopped or redirected/)
    assert.match(prompt, /Skip routine updates, repeats, secrets and logs/)
    assert.match(prompt, /final concise and self-contained/)
    if (autoStages) {
      assert.match(prompt, /titles stages automatically/)
      assert.doesNotMatch(prompt, /action="start"/)
    } else assert.match(prompt, /stage_message with action="start"/)
    assert.ok(events.some(e => e.type === 'tool_result' && e.result.includes('MAX_STAGE_TEXT_LENGTH = 500')))
    assert.deepEqual(events.filter(e => ['assistant_message', 'tool_start', 'answer_committed'].includes(e.type))
      .map(e => e.message || e.toolName || e.content), ['read_file', update, 'read_file', answer])
    assert.equal(events.filter(e => e.type === 'tool_result' && !e.error).length, 2)
    assert.equal(requests[2].messages.filter(m => m.tool_call_id === 'note').length, 1)
  })
}
