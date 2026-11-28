const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { buildSync } = require('esbuild')

const filename = path.join(__dirname, 'mcp-chat-connection.bundle.cjs')
const { outputFiles } = buildSync({
  stdin: {
    contents: `
      export { runAgent, AgentRunner, Blackboard, ToolExecutor } from '../src/main/agent/index'
      export { McpConfigStore } from '../src/main/agent/mcp/McpConfigStore'
      export { McpConnectionService, mcpRegistryServerId } from '../src/main/agent/mcp/McpConnectionService'
      export { McpRuntimeManager } from '../src/main/agent/mcp/McpRuntimeManager'
    `,
    resolveDir: __dirname
  },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false
})
const bundle = new Module(filename, module)
bundle.paths = module.paths
bundle._compile(outputFiles[0].text, filename)
const { runAgent, AgentRunner, Blackboard, ToolExecutor, McpConfigStore, McpConnectionService, mcpRegistryServerId, McpRuntimeManager } = bundle.exports

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-mcp-chat-'))
  const config = new McpConfigStore(directory)
  const calls = []
  const mcp = new McpRuntimeManager({
    getHeaders: id => config.getHeaders(id),
    createConnection: (definition, _options, headers) => {
      calls.push({ definition, headers })
      const schema = { type: 'object', properties: { question: { type: 'string' } } }
      const transport = { close: async () => {} }
      return { transport, client: {
        transport,
        connect: options.connect ?? (async () => {}),
        close: async () => {},
        getServerCapabilities: () => ({ tools: {} }),
        listTools: async () => ({ tools: ['ask_question', 'read_structure'].map(name => ({ name, inputSchema: schema })) }),
        getNegotiatedProtocolVersion: () => '2025-11-25',
        callTool: async ({ name }) => ({ content: [{ type: 'text', text: name }] })
      } }
    }
  })
  const registryEntry = {
    serverName: 'ai.deepwiki/deepwiki',
    title: 'DeepWiki',
    description: 'Ask DeepWiki about repositories.',
    version: '1.0.0',
    endpoint: 'https://mcp.deepwiki.com/mcp'
  }
  const cached = new Map()
  const registry = {
    search: async (query, signal) => {
      signal?.throwIfAborted()
      if (!query.toLowerCase().includes('deepwiki')) return []
      cached.set(registryEntry.serverName, registryEntry)
      return [registryEntry]
    },
    getCached: serverName => cached.get(serverName),
    resolve: async (serverName, expectedEndpoint, signal) => {
      signal?.throwIfAborted()
      if (serverName !== registryEntry.serverName || expectedEndpoint !== registryEntry.endpoint) {
        throw new Error('Unknown MCP registry entry.')
      }
      return registryEntry
    }
  }
  const connections = new McpConnectionService(config, mcp, registry)
  t.after(async () => {
    await mcp.dispose()
    await fs.rm(directory, { recursive: true, force: true })
  })

  let onRun
  t.mock.method(AgentRunner, 'run', async (agent, _history, settings) => onRun(agent, settings))
  const withChat = async (sessionId, callback, confirmAction = async () => true, accessMode = 'confirm', extraRuntime = {}) => {
    onRun = callback
    await runAgent('zipply', [], { accessMode, confirmAction }, () => {}, undefined, [], {
      sessionId, mcp, mcpConnections: connections, skills: { discover: async () => [] }, ...extraRuntime
    })
  }
  return { config, calls, mcp, connections, registryEntry, withChat }
}

async function invoke(agent, settings, name, args) {
  const board = new Blackboard()
  board.setArtifact('config', settings)
  const messages = []
  await ToolExecutor.executeCalls(agent, [{ id: 'call', name, argumentsJson: JSON.stringify(args) }], messages, board, () => {})
  return messages.at(-1).content
}

test('chat approval installs a registry server, loads only the requested schema, and isolates chats', async t => {
  const { config, calls, mcp, registryEntry, withChat } = await fixture(t)
  const approvals = []
  const approve = async action => { approvals.push(action); return true }
  const serverId = mcpRegistryServerId(registryEntry.serverName)
  let askTool
  let readTool

  await withChat('original-chat', async (agent, settings) => {
    assert.match(await invoke(agent, settings, 'manage_mcp', { action: 'search', query: 'deepwiki' }), /ai\.deepwiki\/deepwiki/)
    assert.match(await invoke(agent, settings, 'manage_mcp', { action: 'install', serverName: registryEntry.serverName }), /сохранён в профиле пользователя/i)
    const tools = mcp.listTools(serverId)
    askTool = tools.find(tool => tool.remoteName === 'ask_question')
    readTool = tools.find(tool => tool.remoteName === 'read_structure')
    assert.ok(askTool && readTool)
    const names = () => ToolExecutor.buildToolDefs(agent).map(tool => tool.function.name)
    assert.ok(tools.every(tool => !names().includes(tool.id)))
    assert.match(await invoke(agent, settings, 'search_tools', { query: 'ask_question' }), new RegExp(askTool.id))
    assert.ok(names().includes(askTool.id))
    assert.ok(!names().includes(readTool.id))
    assert.match(await invoke(agent, settings, askTool.id, { question: 'Where is the README?' }), /ask_question/)
  }, approve)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].definition.url, 'https://mcp.deepwiki.com/mcp')
  assert.deepEqual(calls[0].headers, {})
  assert.equal(config.list().length, 1)
  assert.deepEqual(approvals.map(action => action.kind), ['mcp_connection', 'mcp'])

  await withChat('other-chat', async (agent, settings) => {
    assert.equal(agent.getHandler(askTool.id), undefined)
    assert.match(await invoke(agent, settings, 'manage_mcp', { action: 'load', serverId, toolId: askTool.id }), /отсутствует/)
    assert.match(await invoke(agent, settings, 'search_tools', { query: 'ask_question' }), new RegExp(askTool.id))
    assert.ok(agent.getHandler(askTool.id))
  })
  await withChat('original-chat', async (agent, settings) => {
    assert.match(await invoke(agent, settings, 'manage_mcp', { action: 'connect', serverId }), /подключён/i)
    assert.match(await invoke(agent, settings, 'manage_mcp', { action: 'load', serverId, toolId: askTool.id }), /доступен/)
    assert.ok(agent.getHandler(askTool.id))
    await mcp.disconnect(serverId)
    assert.equal(agent.getHandler(askTool.id), undefined)
  })
})

test('refusal, read-only mode and a caller-supplied URL cannot start a connection', async t => {
  const { calls, connections, mcp, withChat } = await fixture(t)
  connections.add({ id: 'deepwiki', transport: 'http', url: 'https://mcp.deepwiki.com/mcp' })
  const args = { action: 'connect', serverId: 'deepwiki' }
  let approvals = 0
  await withChat('chat', async (agent, settings) => {
    assert.match(await invoke(agent, settings, 'manage_mcp', { ...args, url: 'https://example.invalid/mcp' }), /параметры/)
    assert.match(await invoke(agent, { ...settings, accessMode: 'read-only' }, 'manage_mcp', args), /только для чтения/)
    assert.equal(approvals, 0)
    assert.match(await invoke(agent, settings, 'manage_mcp', args), /отклонено или отменено/)
  }, async () => { approvals++; return false })
  assert.equal(approvals, 1)
  assert.deepEqual(calls, [])
  assert.equal(mcp.getStatus('deepwiki').state, 'disconnected')
})

test('cancelling a connection discards a new registration and allows a retry', async t => {
  const controller = new AbortController()
  let attempts = 0
  const { config, mcp, connections, registryEntry } = await fixture(t, { connect: async () => {
    if (++attempts === 1) controller.abort()
  } })
  await assert.rejects(
    connections.connectCatalog(registryEntry.serverName, registryEntry.endpoint, controller.signal),
    { name: 'AbortError' }
  )
  assert.deepEqual(config.list(), [])
  assert.deepEqual(mcp.listServers(), [])
  assert.equal((await connections.connectCatalog(registryEntry.serverName, registryEntry.endpoint)).state, 'connected')
})

test('manage_mcp(connect) syncs selection before onCatalogChanged fires and rolls back on failure', async t => {
  let failServer = false
  const { connections, mcp, withChat } = await fixture(t, {
    connect: async () => {
      if (failServer) throw new Error('Connection refused')
    }
  })
  connections.add({ id: 'deepwiki', transport: 'http', url: 'https://mcp.deepwiki.com/mcp' })
  connections.add({ id: 'broken', transport: 'http', url: 'https://broken.example/mcp' })

  await withChat('sync-chat', async (agent, settings) => {
    let availableDuringCatalogChange = false
    let loadDuringCatalogChange = ''
    const pending = []
    const remove = mcp.onCatalogChanged((changedServerId) => {
      if (changedServerId !== 'deepwiki' || mcp.getStatus('deepwiki').state !== 'connected') return
      const askTool = mcp.listTools('deepwiki').find(tool => tool.remoteName === 'ask_question')
      pending.push(
        invoke(agent, settings, 'manage_mcp', { action: 'list' }).then(listOut => {
          availableDuringCatalogChange = /"id":"deepwiki"[^}]*"available":true/.test(listOut)
        })
      )
      if (askTool) {
        pending.push(
          invoke(agent, settings, 'manage_mcp', { action: 'load', serverId: 'deepwiki', toolId: askTool.id }).then(loadOut => {
            loadDuringCatalogChange = loadOut
          })
        )
      }
    })
    try {
      assert.match(await invoke(agent, settings, 'manage_mcp', { action: 'connect', serverId: 'deepwiki' }), /подключён/i)
      await Promise.all(pending)
      assert.equal(availableDuringCatalogChange, true)
      assert.match(loadDuringCatalogChange, /доступен/)
    } finally {
      remove()
    }

    failServer = true
    assert.match(await invoke(agent, settings, 'manage_mcp', { action: 'connect', serverId: 'broken' }), /Connection refused/)
    const listAfterFail = await invoke(agent, settings, 'manage_mcp', { action: 'list' })
    assert.match(listAfterFail, /"id":"broken"[^}]*"available":false/)
  })
})

test('manage_mcp(load) is blocked in read-only and planMode', async t => {
  const { connections, mcp, withChat } = await fixture(t)
  connections.add({ id: 'deepwiki', transport: 'http', url: 'https://mcp.deepwiki.com/mcp' })

  await withChat('mode-chat', async (agent, settings) => {
    assert.match(await invoke(agent, settings, 'manage_mcp', { action: 'connect', serverId: 'deepwiki' }), /подключён/i)
    const askTool = mcp.listTools('deepwiki').find(tool => tool.remoteName === 'ask_question')
    assert.ok(askTool)

    const blocked = /недоступен в режиме только для чтения|Загрузка схем MCP недоступна/
    const roOut = await invoke(agent, { ...settings, accessMode: 'read-only' }, 'manage_mcp', {
      action: 'load', serverId: 'deepwiki', toolId: askTool.id
    })
    assert.match(roOut, blocked)
    assert.equal(agent.getHandler(askTool.id), undefined)

    // Mode-hidden tools are rejected at execution time even for non-mutating actions.
    assert.match(await invoke(agent, { ...settings, accessMode: 'read-only' }, 'manage_mcp', { action: 'list' }), blocked)

    const planOut = await invoke(agent, { ...settings, planMode: true }, 'manage_mcp', {
      action: 'load', serverId: 'deepwiki', toolId: askTool.id
    })
    assert.match(planOut, /недоступен в режиме планирования|Загрузка схем MCP недоступна/)
    assert.equal(agent.getHandler(askTool.id), undefined)

    // search_tools must not auto-load MCP schemas when only the board marks read-only mode.
    await invoke(agent, { ...settings, accessMode: 'read-only' }, 'search_tools', { query: 'ask_question' })
    assert.equal(agent.getHandler(askTool.id), undefined)
  })
})

test('search_tools discovers and auto-loads connected stdio MCP tools while reporting disconnected stdio in notAttempted', async t => {
  const { calls, connections, mcp, withChat } = await fixture(t)
  connections.add({ id: 'stdio-live', transport: 'stdio', command: process.execPath, args: ['live.js'] })
  connections.add({ id: 'stdio-off', transport: 'stdio', command: process.execPath, args: ['off.js'] })
  await connections.connect('stdio-live')
  assert.equal(calls.length, 1)

  const liveTools = mcp.listTools('stdio-live')
  const askTool = liveTools.find(tool => tool.remoteName === 'ask_question')
  assert.ok(askTool)

  await withChat('stdio-chat', async (agent, settings) => {
    const searchTool = agent.getHandler('search_tools')
    assert.deepEqual(searchTool.getDisplayInfo({ query: 'ask_question' }), { label: 'Поиск инструментов', targetName: 'ask_question' })
    assert.deepEqual(searchTool.getDisplayInfo({}), { label: 'Поиск инструментов' })

    const beforeNames = ToolExecutor.buildToolDefs(agent).map(tool => tool.function.name)
    assert.equal(beforeNames.includes(askTool.id), false)

    const searchOut = await invoke(agent, settings, 'search_tools', { query: 'ask_question' })
    assert.match(searchOut, new RegExp(askTool.id))
    assert.match(searchOut, /stdio-off/)
    assert.equal(calls.length, 1, 'search_tools must never auto-start disconnected stdio servers')
    assert.equal(mcp.getStatus('stdio-off').state, 'disconnected')

    const afterNames = ToolExecutor.buildToolDefs(agent).map(tool => tool.function.name)
    assert.equal(afterNames.includes(askTool.id), true)
    assert.match(await invoke(agent, settings, askTool.id, { question: 'stdio ok?' }), /ask_question/)
  })
})

test('read-only buildToolDefs omits manage_mcp and install_skill while preserving spawn_agent and search_tools', async t => {
  const { connections, withChat } = await fixture(t)
  connections.add({ id: 'deepwiki', transport: 'http', url: 'https://mcp.deepwiki.com/mcp' })

  await withChat('ro-schema-chat', async (agent) => {
    const writableNames = ToolExecutor.buildToolDefs(agent, [], false).map(tool => tool.function.name)
    assert.equal(writableNames.includes('manage_mcp'), true)
    assert.equal(writableNames.includes('install_skill'), true)
    assert.equal(writableNames.includes('spawn_agent'), true)
    assert.equal(writableNames.includes('search_tools'), true)

    const readOnlyNames = ToolExecutor.buildToolDefs(agent, [], true).map(tool => tool.function.name)
    assert.equal(readOnlyNames.includes('manage_mcp'), false)
    assert.equal(readOnlyNames.includes('install_skill'), false)
    assert.equal(readOnlyNames.includes('spawn_agent'), true)
    assert.equal(readOnlyNames.includes('search_tools'), true)
  }, async () => true, 'confirm', {
    skillImport: { importPackage: async () => ({ id: 's1', name: 's1' }) }
  })
})
