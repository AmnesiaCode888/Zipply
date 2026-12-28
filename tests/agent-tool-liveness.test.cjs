const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const path = require('node:path')
const { buildSync } = require('esbuild')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs',
    write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

const { WebFetchTool } = load('src/main/agent/tools/WebFetchTool.ts')
const { TavilySearchTool } = load('src/main/agent/tools/TavilySearchTool.ts')
const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
const args = JSON.stringify({ url: 'https://example.test/page' })

for (const authMode of ['zipply', 'guest']) {
  test('web_search times out while reading JSON in ' + authMode + ' mode without retrying', { timeout: 2000 }, async t => {
    const timeout = new AbortController()
    const budgets = []
    let requests = 0
    t.mock.method(AbortSignal, 'timeout', ms => { budgets.push(ms); return timeout.signal })
    const tool = new TavilySearchTool(async () => {
      requests++
      return {
        ok: authMode === 'zipply',
        json() {
          setImmediate(() => timeout.abort(new DOMException('timeout', 'TimeoutError')))
          return new Promise(() => {})
        }
      }
    })
    const board = { getArtifact: () => ({ authMode, tavilyKey:'test' }) }
    const result = await tool.execute(JSON.stringify({query:'example'}), board)
    assert.equal(result.error, true)
    assert.match(result.formattedContent, /Таймаут/)
    assert.equal(requests, 1)
    assert.deepEqual(budgets, [20000])
  })
}

test('web_fetch stops during the first DNS lookup and never starts a late request', { timeout: 2000 }, async () => {
  const controller = new AbortController()
  let release, requests = 0
  const tool = new WebFetchTool(async () => { requests++; return new Response('late') }, false,
    () => new Promise(resolve => { release = resolve }))
  const result = tool.execute(args, {}, controller.signal)
  controller.abort()
  assert.match((await result).formattedContent, /отменена/)
  release([{ address:'93.184.216.34', family:4 }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests, 0)
})

test('web_fetch deadline covers redirects, body reads and a stuck stream cancellation', { timeout: 2000 }, async t => {
  const timeout = new AbortController()
  const budgets = []
  t.mock.method(AbortSignal, 'timeout', ms => { budgets.push(ms); return timeout.signal })
  let redirected = false
  let cancelled = false
  const tool = new WebFetchTool(async url => {
    if (url.endsWith('/page')) {
      return new Response(new ReadableStream({ cancel() { redirected = true } }),
        { status: 302, headers: { location: '/stream' } })
    }
    return new Response(new ReadableStream({
      pull() { setImmediate(() => timeout.abort()) },
      cancel() { cancelled = true; return new Promise(() => {}) }
    }))
  }, true)
  const result = await tool.execute(args, {})
  assert.equal(result.error, true)
  assert.match(result.formattedContent, /таймаут/)
  assert.equal(redirected, true)
  assert.equal(cancelled, true)
  assert.deepEqual(budgets, [15000])
})

test('nonstandard upstream status cannot throw out of the web_fetch response callback', async t => {
  const stream = require('node:stream').Readable.from([])
  stream.statusCode = 999
  stream.headers = {}
  t.mock.method(require('node:https'), 'request', (url, opts, receive) => {
    const request = new EventEmitter()
    request.end = () => setImmediate(() => receive(stream))
    return request
  })
  const tool = new WebFetchTool(undefined, false, async () => [{ address:'93.184.216.34', family:4 }])
  const result = await tool.execute(args, {})
  assert.equal(result.error, true)
  assert.equal(stream.destroyed, true)
})

test('web_fetch returns a recoverable tool error when the response body breaks', async () => {
  const tool = new WebFetchTool(async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('connection lost')) }
  })), true)
  const result = await tool.execute(args, {})
  assert.equal(result.error, true)
  assert.match(result.formattedContent, /connection lost/)
})

test('malformed numeric HTML entities do not discard the rest of the page', async () => {
  const tool = new WebFetchTool(async () => new Response('<p>Before &#x110000; &#99999999; after</p>',
    { headers: { 'content-type':'text/html' } }), true)
  assert.match((await tool.execute(args, {})).formattedContent, /Before .* after/)
})

function shell() {
  const manager = new TerminalSessionManager()
  const owner = { senderId: 1, sessionId: 'test', workspace: process.cwd() }
  const entry = {
    id: 'terminal', owner, origin:'ai', reusable:true, status:'running', shellKind:'powershell',
    events: new EventEmitter(), rawBuffer:'', rawOffset:0, llmCursor:0, cwd:owner.workspace,
    startedAt:Date.now(), exitCode:null, signal:null
  }
  manager.entries.set(entry.id, entry)
  return { manager, owner, entry }
}

test('all completion marker splits unblock the terminal without losing unterminated output', async () => {
  const { manager, owner, entry } = shell()
  for (let split = 1; split < '__ZDONE_abcdef:7:/work__'.length; split++) {
    entry.pty = { write() {
      const marker = '__ZDONE_' + entry.activeSentinel.token + ':7:/work__\r\n'
      manager.appendRaw(entry, 'result' + marker.slice(0, split))
      manager.appendRaw(entry, marker.slice(split))
    } }
    const result = await manager.runInSession(owner, entry.id, 'sample', { yieldTimeMs:20 })
    assert.equal(result.commandExitCode, 7, 'split ' + split)
    assert.equal(result.output.trim(), 'result')
    assert.equal(manager.getCommandExitCode(owner, entry.id, result.commandId), 7)
    assert.equal(manager.findReusableAiSession(owner)?.id, entry.id)
    assert.equal(entry.events.listenerCount('data'), 0)
  }
})

test('failed terminal writes do not leak a command waiter or reuse a broken channel', async () => {
  for (const broken of [{ child: { stdin: { writable:false } } }, { pty: { write() { throw new Error('EPIPE') } } }]) {
    const { manager, owner, entry } = shell()
    Object.assign(entry, broken)
    await assert.rejects(manager.runInSession(owner, entry.id, 'sample', { yieldTimeMs:50 }), /закрыт|EPIPE/)
    assert.equal(entry.activeSentinel, undefined)
    assert.equal(entry.events.listenerCount('end'), 0)
    assert.equal(entry.events.listenerCount('data'), 0)
    assert.equal(manager.findReusableAiSession(owner), undefined)
  }
})

test('asynchronous pipe errors finish a command even after it yielded to the agent', async () => {
  for (const background of [false, true]) {
    const { manager, owner, entry } = shell()
    let fail
    entry.child = { stdin: { writable: true, write(_data, callback) { fail = () => callback(new Error('EPIPE')) } } }
    const pending = manager.runInSession(owner, entry.id, 'sample', { yieldTimeMs: background ? 0 : 500 })
    if (background) assert.equal((await pending).commandExitCode, null)
    fail()
    const result = await pending
    if (!background) assert.equal(result.commandExitCode, -1)
    assert.equal(manager.getCommandExitCode(owner, entry.id, result.commandId), -1)
    assert.equal(entry.activeSentinel, undefined)
    assert.equal(entry.busy, false)
    assert.equal(manager.findReusableAiSession(owner), undefined)
  }
})

test('run by id cannot write shell commands into a running standalone process', async () => {
  const { manager, owner, entry } = shell()
  let writes = 0
  entry.reusable = false
  entry.pty = { write() { writes++ } }
  await assert.rejects(manager.runInSession(owner, entry.id, 'sample', { yieldTimeMs:10 }), /без id/)
  assert.equal(writes, 0)
  assert.equal(entry.status, 'running')
})
