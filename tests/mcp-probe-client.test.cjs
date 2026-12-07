const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const http = require('node:http')
const Module = require('node:module')
const path = require('node:path')

function loadProbeClient() {
  const result = buildSync({
    entryPoints: [path.resolve(__dirname, '../src/main/services/mcp/McpProbeClient.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(__dirname, 'virtual-mcp-probe.cjs'), module)
  mod.filename = mod.id
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('probeMcpServer discovers tools over Streamable HTTP JSON and SSE responses with bearer auth', async () => {
  const { probeMcpServer } = loadProbeClient()

  let receivedAuth = ''
  const server = http.createServer((req, res) => {
    receivedAuth = req.headers.authorization || ''
    let body = ''
    req.on('data', chunk => { body += chunk.toString() })
    req.on('end', () => {
      const msg = body ? JSON.parse(body) : {}
      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'mcp-session-id': 'sess-1'
        })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'MockHTTP', version: '1.2.3' },
            capabilities: { tools: {} }
          }
        }))
        return
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end()
        return
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const cursor = msg.params?.cursor
        const payload = !cursor
          ? {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{ name: 'search_docs', description: 'Search library docs', annotations: { readOnlyHint: true } }],
                nextCursor: 'page2'
              }
            }
          : {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{ name: 'get_page', description: 'Read page content' }]
              }
            }
        res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
        res.end()
        return
      }
      res.writeHead(404).end()
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const result = await probeMcpServer({
      id: 'mock-http',
      name: 'MockHTTP',
      enabled: true,
      transport: 'http',
      trustPolicy: 'ask',
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { Authorization: 'Bearer probe-token' },
      args: [],
      env: {},
      createdAt: 1,
      updatedAt: 1
    }, 5000)

    assert.equal(receivedAuth, 'Bearer probe-token')
    assert.equal(result.status, 'connected')
    assert.equal(result.serverName, 'MockHTTP')
    assert.equal(result.serverVersion, '1.2.3')
    assert.equal(result.toolCount, 2)
    assert.deepEqual(result.tools, [
      { name: 'search_docs', description: 'Search library docs', readOnlyHint: true },
      { name: 'get_page', description: 'Read page content', readOnlyHint: false }
    ])
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('probeMcpServer reports HTTP 401 auth errors cleanly', async () => {
  const { probeMcpServer } = loadProbeClient()
  const server = http.createServer((_req, res) => {
    res.writeHead(401).end('Unauthorized')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const result = await probeMcpServer({
      id: 'auth-fail',
      name: 'AuthFail',
      enabled: true,
      transport: 'http',
      trustPolicy: 'ask',
      url: `http://127.0.0.1:${port}/mcp`,
      headers: {},
      args: [],
      env: {},
      createdAt: 1,
      updatedAt: 1
    }, 5000)
    assert.equal(result.status, 'error')
    assert.match(result.error, /401/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('probeMcpServer discovers tools over stdio JSON-RPC and terminates process afterward', async () => {
  const { probeMcpServer } = loadProbeClient()
  const inlineServer = `
    let buf = '';
    process.stdin.on('data', chunk => {
      buf += chunk.toString();
      const lines = buf.split(/\\r?\\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-03-26', serverInfo: { name: 'MockStdio', version: '0.1.0' } }
          }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: [{ name: 'echo_env', description: process.env.TEST_MCP_SECRET || 'missing' }] }
          }) + '\\n');
        }
      }
    });
  `
  const result = await probeMcpServer({
    id: 'mock-stdio',
    name: 'MockStdio',
    enabled: true,
    transport: 'stdio',
    trustPolicy: 'ask',
    headers: {},
    command: process.execPath,
    args: ['-e', inlineServer],
    env: { TEST_MCP_SECRET: 'stdio-secret-ok' },
    createdAt: 1,
    updatedAt: 1
  }, 5000)

  assert.equal(result.status, 'connected')
  assert.equal(result.serverName, 'MockStdio')
  assert.equal(result.toolCount, 1)
  assert.equal(result.tools[0].name, 'echo_env')
  assert.equal(result.tools[0].description, 'stdio-secret-ok')
})
