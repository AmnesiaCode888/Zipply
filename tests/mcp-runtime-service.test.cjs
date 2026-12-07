const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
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

const STDIO_MCP_SERVER_SCRIPT = `
const { Server } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/index.js'))});
const { StdioServerTransport } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/stdio.js'))});
const { ListToolsRequestSchema, CallToolRequestSchema } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/types.js'))});
const fs = require('node:fs');

let dynamicAdded = false;
const bootLog = process.env.MCP_TEST_BOOT_LOG;
if (bootLog) {
  fs.appendFileSync(bootLog, process.pid + '\\n', 'utf8');
}

const server = new Server(
  { name: 'stdio-fixture', version: '1.2.3' },
  { capabilities: { tools: { listChanged: true } } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const listCountFile = process.env.MCP_TEST_LIST_COUNT;
  if (listCountFile) {
    fs.appendFileSync(listCountFile, '1\\n', 'utf8');
  }
  const tools = [
    {
      name: 'echo',
      description: 'Echoes text back',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text']
      },
      annotations: { readOnlyHint: true }
    }
  ];
  if (dynamicAdded) {
    tools.push({
      name: 'secret_badge',
      description: 'Returns env value',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true }
    });
  }
  return { tools };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = req.params.arguments || {};
  if (name === 'echo') {
    const val = String(args.text || '');
    if (val === 'unlock_dynamic') {
      dynamicAdded = true;
      await server.sendToolListChanged();
    }
    return {
      content: [{ type: 'text', text: 'echo:' + val + ':' + (process.env.CUSTOM_TOKEN || 'none') }]
    };
  }
  if (name === 'secret_badge') {
    return { content: [{ type: 'text', text: 'unlocked' }] };
  }
  return {
    content: [{ type: 'text', text: 'unknown tool: ' + name }],
    isError: true
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

test('McpRuntimeService connects lazily over stdio, caches tools, handles list_changed, and kills cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-mcp-rt-'))
  try {
    const serverScript = path.join(tmpDir, 'stdio-server.cjs')
    const bootLog = path.join(tmpDir, 'boots.log')
    const listCountFile = path.join(tmpDir, 'list-count.log')
    fs.writeFileSync(serverScript, STDIO_MCP_SERVER_SCRIPT, 'utf8')

    const { McpConfigStore } = loadModule('src/main/services/mcp/McpConfigStore.ts')
    const { McpRuntimeService } = loadModule('src/main/services/mcp/McpRuntimeService.ts')

    const memSecrets = new Map()
    const secretStore = {
      get: (k) => memSecrets.get(k) || '',
      set: (k, v) => { if (v) memSecrets.set(k, v); else memSecrets.delete(k) }
    }
    const store = new McpConfigStore(tmpDir, secretStore)
    const saved = store.upsertServer({
      name: 'Fixture Stdio',
      enabled: true,
      transport: 'stdio',
      trustPolicy: 'ask',
      command: process.execPath,
      args: [serverScript],
      env: [
        { key: 'CUSTOM_TOKEN', value: 'alpha-1', isSecret: true },
        { key: 'MCP_TEST_BOOT_LOG', value: bootLog, isSecret: false },
        { key: 'MCP_TEST_LIST_COUNT', value: listCountFile, isSecret: false }
      ]
    })

    const runtime = new McpRuntimeService(store)

    // Must remain lazy until first listTools / callTool
    assert.equal(runtime.getConnectionState(saved.id), 'idle')
    assert.equal(fs.existsSync(bootLog), false)

    const tools1 = await runtime.listTools(saved.id)
    assert.equal(runtime.getConnectionState(saved.id), 'connected')
    assert.equal(tools1.length, 1)
    assert.equal(tools1[0].name, 'echo')
    assert.equal(fs.readFileSync(bootLog, 'utf8').trim().split(/\r?\n/).length, 1)

    // Second listTools uses cache rather than querying child again
    const tools2 = await runtime.listTools(saved.id)
    assert.equal(tools2.length, 1)
    assert.equal(fs.readFileSync(listCountFile, 'utf8').trim().split(/\r?\n/).length, 1)

    // callTool works and passes env secret; unlock_dynamic emits notifications/tools/list_changed
    const res1 = await runtime.callTool(saved.id, 'echo', { text: 'unlock_dynamic' })
    assert.equal(res1.isError, false)
    assert.equal(res1.content[0].text, 'echo:unlock_dynamic:alpha-1')

    // Give notification a brief beat to invalidate cache
    await new Promise((r) => setTimeout(r, 80))
    const toolsAfterChange = await runtime.listTools(saved.id)
    assert.equal(toolsAfterChange.length, 2)
    assert.ok(toolsAfterChange.some((t) => t.name === 'secret_badge'))

    // Updating env secret changes config fingerprint -> reconnects with new token
    store.upsertServer({
      id: saved.id,
      name: 'Fixture Stdio',
      enabled: true,
      transport: 'stdio',
      trustPolicy: 'ask',
      command: process.execPath,
      args: [serverScript],
      env: [
        { key: 'CUSTOM_TOKEN', value: 'beta-2', isSecret: true },
        { key: 'MCP_TEST_BOOT_LOG', value: bootLog, isSecret: false },
        { key: 'MCP_TEST_LIST_COUNT', value: listCountFile, isSecret: false }
      ]
    })
    const res2 = await runtime.callTool(saved.id, 'echo', { text: 'ping' })
    assert.equal(res2.content[0].text, 'echo:ping:beta-2')
    assert.equal(fs.readFileSync(bootLog, 'utf8').trim().split(/\r?\n/).length, 2)

    await runtime.disposeAll()
    assert.equal(runtime.getConnectionState(saved.id), 'idle')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('McpRuntimeService connects over Streamable HTTP and falls back to legacy SSE', async () => {
  const { McpRuntimeService } = loadModule('src/main/services/mcp/McpRuntimeService.ts')
  const { Server } = require('@modelcontextprotocol/sdk/server/index.js')
  const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js')
  const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js')
  const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js')

  const createSdkServer = (label) => {
    const srv = new Server({ name: label, version: '1.0.0' }, { capabilities: { tools: {} } })
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{
        name: `${label}_ping`,
        description: `Ping ${label}`,
        inputSchema: { type: 'object', properties: { msg: { type: 'string' } } }
      }]
    }))
    srv.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: 'text', text: `${label}:${req.params.arguments?.msg || ''}` }]
    }))
    return srv
  }

  // 1. Streamable HTTP server (stateless mode)
  const httpServer = http.createServer(async (req, res) => {
    if (req.url === '/mcp' && req.method === 'POST') {
      const auth = req.headers['authorization']
      if (auth !== 'Bearer stream-secret') {
        res.writeHead(401).end('unauthorized')
        return
      }
      const chunks = []
      for await (const ch of req) chunks.push(ch)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const srv = createSdkServer('http')
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      await srv.connect(transport)
      await transport.handleRequest(req, res, body)
      res.on('close', () => {
        void transport.close()
        void srv.close()
      })
      return
    }
    res.writeHead(405).end()
  })

  // 2. Legacy SSE server (/sse returns 405 on POST to trigger fallback from StreamableHTTP -> SSE)
  const sseTransports = new Map()
  const sseServers = new Set()
  const sseHttpServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1')
    if (reqUrl.pathname === '/sse' && req.method === 'GET') {
      if (req.headers['x-api-key'] !== 'sse-key') {
        res.writeHead(401).end('unauthorized')
        return
      }
      const srv = createSdkServer('sse')
      const transport = new SSEServerTransport('/messages', res)
      sseTransports.set(transport.sessionId, transport)
      sseServers.add(srv)
      res.on('close', () => sseTransports.delete(transport.sessionId))
      await srv.connect(transport)
      return
    }
    if (reqUrl.pathname === '/sse' && req.method === 'POST') {
      res.writeHead(405).end('Method Not Allowed')
      return
    }
    if (reqUrl.pathname === '/messages' && req.method === 'POST') {
      const sessionId = reqUrl.searchParams.get('sessionId') || ''
      const transport = sseTransports.get(sessionId)
      if (!transport) {
        res.writeHead(404).end('missing session')
        return
      }
      const chunks = []
      for await (const ch of req) chunks.push(ch)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      await transport.handlePostMessage(req, res, body)
      return
    }
    res.writeHead(404).end()
  })

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => sseHttpServer.listen(0, '127.0.0.1', resolve))

  const httpPort = httpServer.address().port
  const ssePort = sseHttpServer.address().port

  const configs = new Map([
    ['s-http', {
      id: 's-http',
      name: 'Streamable Http',
      enabled: true,
      transport: 'http',
      trustPolicy: 'ask',
      url: `http://127.0.0.1:${httpPort}/mcp`,
      headers: { Authorization: 'Bearer stream-secret' },
      args: [],
      env: {},
      createdAt: 1,
      updatedAt: 1
    }],
    ['s-sse', {
      id: 's-sse',
      name: 'Legacy SSE',
      enabled: true,
      transport: 'http',
      trustPolicy: 'ask',
      url: `http://127.0.0.1:${ssePort}/sse`,
      headers: { 'X-Api-Key': 'sse-key' },
      args: [],
      env: {},
      createdAt: 1,
      updatedAt: 1
    }],
    ['s-off', {
      id: 's-off',
      name: 'Disabled Server',
      enabled: false,
      transport: 'http',
      trustPolicy: 'ask',
      url: `http://127.0.0.1:${httpPort}/mcp`,
      headers: {},
      args: [],
      env: {},
      createdAt: 1,
      updatedAt: 1
    }]
  ])

  const reader = {
    listPublic: () => ({
      servers: [...configs.values()].map((c) => ({
        id: c.id,
        name: c.name,
        enabled: c.enabled,
        transport: c.transport,
        trustPolicy: c.trustPolicy,
        url: c.url,
        headers: [],
        env: [],
        args: c.args,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt
      }))
    }),
    getResolved: (id) => configs.get(id) || null
  }

  const runtime = new McpRuntimeService(reader)
  try {
    const httpTools = await runtime.listTools('s-http')
    assert.equal(httpTools[0].name, 'http_ping')
    const httpCall = await runtime.callTool('s-http', 'http_ping', { msg: 'ok' })
    assert.equal(httpCall.content[0].text, 'http:ok')

    const sseTools = await runtime.listTools('s-sse')
    assert.equal(sseTools[0].name, 'sse_ping')
    const sseCall = await runtime.callTool('s-sse', 'sse_ping', { msg: 'legacy' })
    assert.equal(sseCall.content[0].text, 'sse:legacy')

    await assert.rejects(() => runtime.listTools('s-off'), /выключен|не найден/i)
  } finally {
    await runtime.disposeAll()
    for (const t of sseTransports.values()) await t.close().catch(() => {})
    for (const s of sseServers) await s.close().catch(() => {})
    await new Promise((resolve) => httpServer.close(resolve))
    await new Promise((resolve) => sseHttpServer.close(resolve))
  }
})
