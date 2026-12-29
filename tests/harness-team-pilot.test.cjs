// Identical workload and two disjoint outputs. Only the provider replies are
// scripted. Tree token counts come from the runtime estimator, without billing.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const mod = new Module(path.resolve(__dirname, 'team-pilot-bundle.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({ stdin: {
  contents: ['index', 'services/SubagentManager', 'core/RunJournal']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'),
  resolveDir: path.resolve(__dirname, '..')
}, platform: 'node', bundle: true, format: 'cjs', write: false, packages: 'external' }).outputFiles[0].text, mod.filename)
const { runAgent, SubagentManager, TeamControlTool, RunJournalStore } = mod.exports
const packages = ['web', 'api']
const goal = 'Create web/output.txt and api/output.txt from the lowercase value in each input.txt.'
const output = dir => dir + '/output.txt'
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const read = dir => call('read-' + dir, 'read_file', { path: dir + '/input.txt' })
const write = (dir, value) => call('write-' + dir, 'write_file', { path: output(dir), content: value })
const tools = (...tool_calls) => ({ content: null, tool_calls })
const finish = () => tools(call('complete', 'update_plan', {
  expectedRevision: 1, operations: [{ op: 'complete', id: 'convert', result: 'Created both outputs.' }]
}))

async function trial(t, mode) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-team-pilot-')))
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }))
  const root = path.join(tmp, 'project')
  const sources = { web: 'WEB_VALUE=ALPHA', api: 'API_VALUE=BRAVO' }
  for (const dir of packages) {
    await fs.mkdir(path.join(root, dir), { recursive: true })
    await fs.writeFile(path.join(root, dir, 'input.txt'), sources[dir])
  }
  const control = new AbortController()
  const team = new SubagentManager(() => {}, control.signal, { rootRunId: 'root', maxActive: 2 })
  const solo = mode === 'solo', writers = mode === 'partitioned'
  const task = dir => (writers ? 'Create ' + output(dir) + ' using the lowercase value from ' : 'Return the value from ') + dir + '/input.txt'
  const journal = new RunJournalStore(path.join(tmp, 'journal'))
  const taskState = { goal, constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: goal, planRevision: 1,
    plan: [{ id: 'convert', kind: 'edit', text: goal, status: 'in_progress', targets: packages.map(output) }] }
  const history = [{ role: 'user', content: goal }]
  await journal.startRun({ runId: 'root', sessionId: 'pilot', requestId: 'request', workspacePath: root,
    agentId: 'zipply', taskState, history })
  const arrivals = new Set()
  const bothStarted = Promise.withResolvers()
  const requests = []
  const toolResults = new Set()
  const events = []
  // The model must receive the real input or delegated report before writing.
  const value = (body, dir) => {
    const feedback = body.messages.filter(m => m.role === 'tool').map(m => m.content).join('\n')
    const match = new RegExp(dir.toUpperCase() + '_VALUE=([A-Z]+)').exec(feedback)
    assert.ok(match, 'Missing input from ' + dir + ' for ' + mode)
    return match[1]
  }
  async function respond(body) {
    const dir = packages.find(p => body.messages.some(m => m.role === 'user' && m.content === task(p)))
    const turn = requests.filter(r => r.dir === dir).length
    const available = new Set(body.tools.map(d => d.function.name))
    requests.push({ dir })
    for (const msg of body.messages) {
      if (msg.role === 'tool') toolResults.add((dir || 'parent') + '/' + msg.tool_call_id)
    }
    if (dir) {
      assert.equal(available.has('write_file'), writers)
      assert.equal(available.has('terminal'), false)
      if (turn === 0) {
        // Require concurrent leases before either child can finish. No sleeps
        // or assumptions about which one reaches the transport first.
        arrivals.add(dir)
        if (arrivals.size === packages.length) bothStarted.resolve()
        const timer = setTimeout(() => bothStarted.reject(new Error('Both children must start concurrently')), 10000)
        try { await bothStarted.promise } finally { clearTimeout(timer) }
        return tools(read(dir))
      }
      const current = value(body, dir)
      if (writers && turn === 1) return tools(write(dir, current.toLowerCase()))
      return { content: dir.toUpperCase() + '_VALUE=' + current }
    }
    assert.equal(available.has('manage_agents'), !solo)
    if (turn === 0) {
      if (solo) return tools(...packages.map(read))
      return tools(...packages.map(p => call('assign-' + p, 'manage_agents', {
        action: 'spawn', task: task(p), name: p, role: writers ? 'worker' : 'explorer',
        ...(writers && { write_paths: [output(p)] })
      })), call('wait', 'manage_agents', { action: 'wait', timeout_ms: 15000 }))
    }
    if (!writers && turn === 1) return tools(...packages.map(p => write(p, value(body, p).toLowerCase())))
    if (turn === (writers ? 1 : 2)) return finish()
    return { content: 'Both outputs are ready.' }
  }
  try {
    await runAgent('zipply', history, {
      model: 'test', stream: false, workspacePath: root, accessMode: 'automatic', harnessExperiments: { team: mode },
      taskState, runLimits: { rounds: 6 }, maxAttempts: 1,
      consumeAgentMessages: () => team.consumeParentMessages(),
      beforeTeamFinal: () => team.beforeFinal(control.signal),
      hasRunningTeam: () => team.hasRunning(),
      closeTeam: () => team.close(),
      onMutationStart: (entry, checkpoint) => journal.recordToolStart('pilot', entry, 'root', checkpoint),
      onMutationResult: (entry, checkpoint) => journal.recordToolResult('pilot', entry, 'root', checkpoint),
      onRunCheckpoint: checkpoint => journal.updateProgress('pilot', checkpoint, 'root'),
      requestTransport: async (_, init) => Response.json({ choices: [{ message: await respond(JSON.parse(init.body)) }] })
    }, event => events.push(event), control.signal, solo ? [] : [new TeamControlTool(team, false, false, mode)])
  } finally {
    bothStarted.resolve()
    await team.close()
  }
  const summary = events.find(e => e.type === 'run_summary')?.summary
  assert.equal(summary?.reason, 'completed', JSON.stringify(summary))
  assert.equal(summary.taskOutcome, 'answered', 'external assertions cannot certify a model answer')
  assert.deepEqual([...summary.filesTouched].sort(), packages.map(output).sort())
  const children = team.list()
  assert.equal(children.length, solo ? 0 : 2)
  assert.equal(arrivals.size, children.length)
  for (const child of children) assert.equal(child.status, 'completed', child.result)
  const record = await journal.load('pilot')
  assert.equal(record.taskState.plan[0].status, 'completed')
  assert.equal(record.tools.length, 2)
  for (const dir of packages) {
    const target = path.join(root, output(dir))
    const entry = record.tools.find(item => item.targetPaths?.[0].path === target)
    assert.equal(entry?.status, 'completed')
    if (writers) {
      assert.equal(entry.worker.workerId, children.find(c => c.name === dir).id)
      assert.equal(entry.worker.stepId, 'convert')
    } else assert.equal(entry.worker, undefined)
    assert.deepEqual((await fs.readdir(path.join(root, dir))).sort(), ['input.txt', 'output.txt'])
    assert.equal(await fs.readFile(path.join(root, dir, 'input.txt'), 'utf8'), sources[dir])
    assert.equal(await fs.readFile(target, 'utf8'), dir === 'web' ? 'alpha' : 'bravo')
  }
  const ownTools = events.filter(e => e.type === 'tool_result')
  const childTools = children.flatMap(c => c.activities.filter(a => a.kind === 'tool'))
  assert.ok(ownTools.every(e => !e.error))
  assert.ok(childTools.every(a => a.status === 'completed'))
  // manage_agents is hidden in the UI. Count its replies once in history.
  assert.equal(ownTools.length + childTools.length, 5)
  const childRequests = children.reduce((sum, c) => sum + c.usage.generationCounts.primary, 0)
  const childTokens = children.reduce((sum, c) => sum + c.usage.totalTokens, 0)
  assert.equal(childRequests, requests.filter(r => r.dir).length)
  assert.equal(summary.usage.generationCounts.primary, requests.length)
  assert.equal(summary.rounds + childRequests, requests.length)
  assert.ok(summary.usage.totalTokens > childTokens)
  assert.equal(summary.usage.childTokens ?? 0, childTokens)
  assert.ok(summary.usage.estimated)
  return { mode, outputs: 2, parentRounds: summary.rounds, treeRequests: requests.length, childRequests,
    treeTools: toolResults.size, workerWrites: record.tools.filter(item => item.worker).length,
    treeEstimatedTokens: summary.usage.totalTokens, childEstimatedTokens: childTokens,
    treeSchemaTokens: summary.usage.cumulativeSchemaTokens }
}

test('C5 pilot: identical two-file conversion with solo, parallel readers and disjoint writers', { timeout: 60000 }, async t => {
  const results = []
  for (const mode of ['solo', 'parallel-read', 'partitioned']) {
    const metrics = await trial(t, mode)
    t.diagnostic('harness-team-pilot ' + JSON.stringify(metrics))
    results.push(metrics)
  }
  assert.deepEqual(results.map(r => r.workerWrites), [0, 0, 2])
  assert.deepEqual(results.map(r => r.treeRequests), [4, 8, 9])
  assert.deepEqual(results.map(r => r.treeTools), [5, 8, 8])
})
