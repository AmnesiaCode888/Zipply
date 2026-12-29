const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

const filename = path.resolve('tests/scheduled-tasks.bundle.cjs')
const bundle = buildSync({
  stdin: {
    contents: `export { ScheduledTaskStore } from './src/main/services/ScheduledTaskStore';
      export { ScheduleTaskTool } from './src/main/agent/tools/ScheduleTaskTool';`,
    resolveDir: process.cwd()
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false
}).outputFiles[0].text
const bundled = new Module(filename, module)
bundled.filename = filename
bundled.paths = module.paths
bundled._compile(bundle, filename)
const { ScheduledTaskStore, ScheduleTaskTool } = bundled.exports

async function setup(t) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-scheduled-'))
  const directory = path.join(workspace, 'pending')
  let notifications = 0
  const makeStore = () => {
    const store = new ScheduledTaskStore(directory, () => { notifications++ })
    t.after(() => store.stop())
    return store
  }
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  return { workspace, makeStore, notifications: () => notifications }
}

test('a due task survives restart and can be claimed exactly once by its original chat', async t => {
  const { workspace, makeStore, notifications } = await setup(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const original = makeStore()
  const task = await original.create('chat-a', workspace, 'Check build', now + 30_000)
  assert.equal(original.nextDue(new Set(['chat-a'])), null)
  assert.equal(original.claim('chat-a', task.id, workspace), null)
  original.stop()

  now += 60_000
  const restarted = makeStore()
  restarted.refresh()
  assert.equal(notifications(), 1)
  assert.equal(restarted.nextDue(new Set(['chat-b'])), null)
  assert.equal(restarted.cancel('chat-b', task.id), false)
  assert.deepEqual(restarted.nextDue(new Set(['chat-a'])), task)
  assert.deepEqual(restarted.claim('chat-a', task.id, workspace), task)
  assert.equal(makeStore().claim('chat-a', task.id, workspace), null)
})

test('tool validates dates and delays, cancels a task by ID and refuses a changed workspace', async t => {
  const { workspace, makeStore } = await setup(t)
  const store = makeStore()
  const tool = new ScheduleTaskTool(store, 'chat-a', workspace)
  let now = Date.parse('2030-01-01T00:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const call = args => tool.execute(JSON.stringify(args), {})
  const create = { action: 'create', prompt: 'Check build' }
  for (const args of [
    { delay_seconds: 0 }, { delay_seconds: 1.5 },
    { run_at: '2030-02-30T12:00:00Z' }, { run_at: '2030-03-02' }, { run_at: '2029-12-31T12:00:00Z' }
  ]) assert.equal((await call({ ...create, ...args })).error, true)

  const first = (await call({ ...create, run_at: '2030-01-02T12:00:00.100+03:00' })).data
  assert.equal(first.runAt, Date.parse('2030-01-02T09:00:00.100Z'))
  assert.match((await call({ action: 'list' })).formattedContent, new RegExp(first.id))
  assert.equal((await call({ action: 'cancel', id: first.id.slice(0, 8) })).error, false)
  assert.deepEqual(store.list('chat-a'), [])

  const local = (await call({ ...create, run_at: '2030-01-02T12:00:00' })).data
  assert.equal(local.runAt, new Date('2030-01-02T12:00:00').getTime())
  store.cancel('chat-a', local.id)

  const second = (await call({ ...create, delay_seconds: 1 })).data
  const differentWorkspace = path.join(workspace, 'other')
  await fs.mkdir(differentWorkspace, { recursive: true })
  now += 1_000
  assert.throws(() => store.claim('chat-a', second.id, differentWorkspace), /папка чата изменилась/)
  assert.match(store.list('chat-a')[0].blockedReason, /папка чата изменилась/)
  assert.match((await call({ action: 'list' })).formattedContent, /Ожидает/)
  assert.equal(store.nextDue(new Set(['chat-a'])), null)
  assert.deepEqual(makeStore().list('chat-a'), [second])
  now += 30_000
  assert.equal(store.nextDue(new Set(['chat-a'])).id, second.id)
  assert.deepEqual(store.claim('chat-a', second.id, workspace), second)
  assert.equal(store.claim('chat-a', second.id, workspace), null)
  await call({ ...create, delay_seconds: 1 })
  store.discardSession('chat-a')
  assert.deepEqual(store.list('chat-a'), [])

  const reminder = (await call({ action: 'remind', delay_seconds: 60, run_at: '2029-12-31T12:00:00Z' })).data
  assert.equal(reminder.kind, 'reminder')
  assert.equal(reminder.runAt, now + 60_000)
  assert.equal(reminder.prompt, '')
  assert.deepEqual(store.takeDueReminderAlerts(new Set(['chat-a'])), [])
  now += 60_000
  assert.deepEqual(store.takeDueReminderAlerts(new Set(['chat-b'])), [])
  assert.deepEqual(store.takeDueReminderAlerts(new Set(['chat-a'])), [reminder])
  assert.deepEqual(store.takeDueReminderAlerts(new Set(['chat-a'])), [])
  assert.deepEqual(store.claim('chat-a', reminder.id, path.join(workspace, 'missing')), reminder)
})


test('an unavailable workspace keeps the due task for retry across a restart', async t => {
  const { workspace: root, makeStore } = await setup(t)
  const workspace = path.join(root, 'project')
  await fs.mkdir(workspace)
  const store = makeStore()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const task = await store.create('chat-a', workspace, 'Check build', now + 100)
  now += 100
  const renamed = workspace + '-offline'
  await fs.rename(workspace, renamed)
  try {
    assert.throws(() => store.claim('chat-a', task.id, workspace), /Задача сохранена/)
    assert.equal(store.nextDue(new Set(['chat-a'])), null)
    assert.equal(makeStore().list('chat-a')[0].id, task.id)
  } finally {
    await fs.rename(renamed, workspace)
  }
  now += 30_000
  assert.equal(store.nextDue(new Set(['chat-a'])).id, task.id)
  assert.deepEqual(store.claim('chat-a', task.id, workspace), task)
  assert.equal(store.claim('chat-a', task.id, workspace), null)
})
