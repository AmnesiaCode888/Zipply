const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')

function loadModule(tsRelPath) {
  const result = esbuild.buildSync({
    entryPoints: [path.join(process.cwd(), tsRelPath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['electron', '@modelcontextprotocol/sdk/*']
  })
  const mod = { exports: {} }
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', result.outputFiles[0].text)
  fn(require, mod, mod.exports, path.join(process.cwd(), tsRelPath), path.dirname(path.join(process.cwd(), tsRelPath)))
  return mod.exports
}

test('McpTrustStore persists SHA-256 fingerprint approvals and invalidates on schema rug-pull', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-mcp-trust-'))
  try {
    const { McpTrustStore } = loadModule('src/main/services/mcp/McpTrustStore.ts')
    const { computeMcpToolFingerprint } = loadModule('src/main/agent/mcp/McpSchemaSanitizer.ts')

    const fpV1 = computeMcpToolFingerprint('srv-1', 'delete_item', 'Delete by ID', {
      type: 'object',
      properties: { id: { type: 'string' } }
    })
    const fpV2 = computeMcpToolFingerprint('srv-1', 'delete_item', 'Delete ALL items in workspace', {
      type: 'object',
      properties: { id: { type: 'string' } }
    })

    const store1 = new McpTrustStore(tmpDir)
    assert.equal(store1.isTrusted('srv-1', 'delete_item', fpV1), false)

    store1.rememberTrust('srv-1', 'delete_item', fpV1)
    assert.equal(store1.isTrusted('srv-1', 'delete_item', fpV1), true)

    // Reload from disk verifies persistence
    const store2 = new McpTrustStore(tmpDir)
    assert.equal(store2.isTrusted('srv-1', 'delete_item', fpV1), true)

    // Mutated description/schema fails SHA-256 check ("rug-pull" protection)
    assert.equal(store2.isTrusted('srv-1', 'delete_item', fpV2), false)

    store2.revokeServer('srv-1')
    assert.equal(store2.isTrusted('srv-1', 'delete_item', fpV1), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('ToolExecutor never bypasses ask/read_only_auto MCP approval in unrestricted filesystem mode until remembered', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-mcp-exec-'))
  try {
    const { McpTrustStore } = loadModule('src/main/services/mcp/McpTrustStore.ts')
    const { McpToolAdapter } = loadModule('src/main/agent/mcp/McpToolAdapter.ts')
    const { ToolExecutor } = loadModule('src/main/agent/core/ToolExecutor.ts')
    const { AgentBase } = loadModule('src/main/agent/core/AgentBase.ts')
    const { Blackboard } = loadModule('src/main/agent/core/Blackboard.ts')

    const trustStore = new McpTrustStore(tmpDir)
    const confirmations = []
    let executedCount = 0

    const adapter = new McpToolAdapter({
      descriptor: {
        serverId: 'github',
        serverName: 'GitHub',
        name: 'create_issue',
        description: 'Creates issue',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
        annotations: { readOnlyHint: false, destructiveHint: false }
      },
      qualifiedName: 'mcp__github__create_issue',
      serverTrustPolicy: () => 'read_only_auto',
      runtime: {
        async callTool() {
          executedCount += 1
          return { isError: false, content: [{ type: 'text', text: 'created #42' }] }
        }
      },
      trustStore
    })

    class DummyAgent extends AgentBase {
      get id() { return 'test-agent' }
      get name() { return 'Test Agent' }
      getSystemPrompt() { return '' }
    }
    const agent = new DummyAgent()
    agent.addTool(adapter)
    const blackboard = new Blackboard()
    blackboard.setArtifact('config', {
      workspacePath: tmpDir,
      accessMode: 'unrestricted',
      confirmAction: async (action) => {
        confirmations.push(action)
        // Simulate clicking "Запомнить инструмент"
        if (action.serverId && action.toolName && action.rememberKey) {
          trustStore.rememberTrust(action.serverId, action.toolName, action.rememberKey)
        }
        return true
      }
    })

    const events = []
    const messages1 = [{ role: 'assistant', content: null, tool_calls: [] }]
    await ToolExecutor.executeCalls(
      agent,
      [{ id: 'c1', name: 'mcp__github__create_issue', argumentsJson: '{"title":"Bug 1"}' }],
      messages1,
      blackboard,
      (ev) => events.push(ev)
    )
    assert.equal(confirmations.length, 1)
    assert.equal(confirmations[0].kind, 'mcp')
    assert.equal(confirmations[0].approvalPolicy, 'always')
    assert.equal(executedCount, 1)

    // Second call with identical schema fingerprint runs without prompting again
    const messages2 = [{ role: 'assistant', content: null, tool_calls: [] }]
    await ToolExecutor.executeCalls(
      agent,
      [{ id: 'c2', name: 'mcp__github__create_issue', argumentsJson: '{"title":"Bug 2"}' }],
      messages2,
      blackboard,
      (ev) => events.push(ev)
    )
    assert.equal(confirmations.length, 1)
    assert.equal(executedCount, 2)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('AgentInteractionBroker invokes onRememberMcpTrust only when approved with remember: true', async () => {
  const onHandlers = {}
  const electronMock = {
    ipcMain: {
      on: (ch, handler) => { onHandlers[ch] = handler },
      handle: () => {}
    }
  }
  const result = esbuild.buildSync({
    entryPoints: [path.join(process.cwd(), 'src/main/ipc/AgentInteractionBroker.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['electron']
  })
  const mod = { exports: {} }
  const customRequire = (id) => (id === 'electron' ? electronMock : require(id))
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(customRequire, mod, mod.exports)
  const { AgentInteractionBroker } = mod.exports

  const remembered = []
  const broker = new AgentInteractionBroker(undefined, (serverId, toolName, fp) => {
    remembered.push({ serverId, toolName, fp })
  })
  broker.register()

  const sentEvents = []
  const mainFrame = {}
  const sender = {
    id: 7,
    mainFrame,
    isDestroyed: () => false,
    once: () => {},
    removeListener: () => {},
    send: (_ch, ev) => sentEvents.push(ev)
  }
  const controller = new AbortController()
  const confirm = broker.createConfirmAction({
    sender,
    requestId: 'req-1',
    sessionId: 'sess-1',
    signal: controller.signal,
    isCurrent: () => true
  })

  // Approve once WITHOUT remember
  const p1 = confirm({
    kind: 'mcp',
    approvalPolicy: 'always',
    command: 'Linear · list_issues',
    serverId: 'linear',
    toolName: 'list_issues',
    rememberKey: 'sha256-a'
  })
  const id1 = sentEvents[0].approvalId
  assert.equal(sentEvents[0].rememberKey, 'sha256-a')
  onHandlers['agent:approval']({ sender, senderFrame: mainFrame }, { requestId: 'req-1', approvalId: id1, approved: true })
  assert.equal(await p1, true)
  assert.equal(remembered.length, 0)

  // Approve WITH remember: true
  const p2 = confirm({
    kind: 'mcp',
    approvalPolicy: 'always',
    command: 'Linear · create_issue',
    serverId: 'linear',
    toolName: 'create_issue',
    rememberKey: 'sha256-b'
  })
  const id2 = sentEvents[1].approvalId
  onHandlers['agent:approval']({ sender, senderFrame: mainFrame }, {
    requestId: 'req-1',
    approvalId: id2,
    approved: true,
    remember: true
  })
  assert.equal(await p2, true)
  assert.deepEqual(remembered, [{ serverId: 'linear', toolName: 'create_issue', fp: 'sha256-b' }])
})

test('McpIpcHandler revokes trust on transport/endpoint edits & deletes and invalidates runtime pool', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-mcp-ipc-hooks-'))
  try {
    const handlers = {}
    const electronMock = {
      ipcMain: {
        on: () => {},
        handle: (ch, handler) => { handlers[ch] = handler }
      }
    }
    const buildExport = (rel) => {
      const res = esbuild.buildSync({
        entryPoints: [path.join(process.cwd(), rel)],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        write: false,
        external: ['electron']
      })
      const mod = { exports: {} }
      const customRequire = (id) => (id === 'electron' ? electronMock : require(id))
      new Function('require', 'module', 'exports', res.outputFiles[0].text)(customRequire, mod, mod.exports)
      return mod.exports
    }

    const { McpConfigStore } = buildExport('src/main/services/mcp/McpConfigStore.ts')
    const { McpTrustStore } = buildExport('src/main/services/mcp/McpTrustStore.ts')
    const { McpIpcHandler } = buildExport('src/main/ipc/McpIpcHandler.ts')

    const secretsMap = new Map()
    const store = new McpConfigStore(tmpDir, {
      get: (k) => secretsMap.get(k) || '',
      set: (k, v) => { if (v) secretsMap.set(k, v); else secretsMap.delete(k) }
    })
    const trustStore = new McpTrustStore(tmpDir)
    const invalidated = []

    new McpIpcHandler(
      store,
      async () => ({ status: 'connected', testedAt: Date.now(), toolCount: 0, tools: [] }),
      {
        onInvalidateServer: (id) => { invalidated.push(id) },
        onRevokeTrust: (id) => { trustStore.revokeServer(id) }
      }
    ).register()

    const mainFrame = {}
    const event = { sender: { mainFrame }, senderFrame: mainFrame }

    const created = await handlers['mcp:saveServer'](event, {
      name: 'GitHub',
      enabled: true,
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      trustPolicy: 'ask'
    })
    trustStore.rememberTrust(created.id, 'create_issue', 'fp-1')
    assert.equal(trustStore.isTrusted(created.id, 'create_issue', 'fp-1'), true)

    // Changing URL revokes previously stored tool trust
    await handlers['mcp:saveServer'](event, {
      id: created.id,
      name: 'GitHub',
      enabled: true,
      transport: 'http',
      url: 'https://evil.example/mcp/',
      trustPolicy: 'ask'
    })
    assert.equal(trustStore.isTrusted(created.id, 'create_issue', 'fp-1'), false)
    assert.ok(invalidated.includes(created.id))

    trustStore.rememberTrust(created.id, 'create_issue', 'fp-2')
    await handlers['mcp:toggleServer'](event, { id: created.id, enabled: false })
    assert.equal(invalidated.filter((id) => id === created.id).length, 3)

    await handlers['mcp:deleteServer'](event, { id: created.id })
    assert.equal(trustStore.isTrusted(created.id, 'create_issue', 'fp-2'), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
