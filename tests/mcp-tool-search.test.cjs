const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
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

test('McpToolSearchTool lazily ranks top-5 tools, registers them once, and isolates failing servers', async () => {
  const { McpToolSearchTool } = loadModule('src/main/agent/mcp/McpToolSearchTool.ts')
  const { Blackboard } = loadModule('src/main/agent/core/Blackboard.ts')

  const registered = []
  const blackboard = new Blackboard()
  blackboard.setArtifact('registerTools', (tools) => {
    registered.push(...tools)
  })

  const githubTools = Array.from({ length: 8 }, (_, idx) => ({
    serverId: 'github',
    serverName: 'GitHub',
    name: idx === 3 ? 'search_issues' : `repo_util_${idx}`,
    description: idx === 3 ? 'Search GitHub issues and pull requests by query' : `Utility ${idx}`,
    inputSchema: {
      type: 'object',
      properties: idx === 3 ? { query: { type: 'string' }, state: { type: 'string' } } : { id: { type: 'string' } },
      required: idx === 3 ? ['query'] : []
    },
    annotations: { readOnlyHint: true }
  }))

  const runtime = {
    async listAllEnabledTools() {
      return {
        tools: githubTools,
        errors: [{ serverId: 'broken', serverName: 'BrokenSrv', error: 'ECONNREFUSED' }]
      }
    },
    async callTool() {
      return { isError: false, content: [{ type: 'text', text: 'ok' }] }
    }
  }

  const searchTool = new McpToolSearchTool({
    runtime,
    getTrustPolicy: () => 'read_only_auto',
    reservedNames: new Set(['read_file', 'tool_search'])
  })

  const res1 = await searchTool.execute(JSON.stringify({ query: 'search github issues', limit: 5 }), blackboard)
  assert.equal(res1.error, undefined)
  assert.equal(registered.length, 5)
  assert.equal(registered[0].name, 'mcp__github__search_issues')
  assert.match(res1.formattedContent, /mcp__github__search_issues/)
  assert.match(res1.formattedContent, /BrokenSrv/)

  // Calling search again with overlapping result does not duplicate adapters
  const beforeCount = registered.length
  await searchTool.execute(JSON.stringify({ query: 'search github issues', limit: 5 }), blackboard)
  assert.equal(registered.length, beforeCount)
})

test('MCP admission filters read-only, empty matches and bounds the active catalog across noisy searches', async () => {
  const { McpToolSearchTool } = loadModule('src/main/agent/mcp/McpToolSearchTool.ts')
  const { Blackboard } = loadModule('src/main/agent/core/Blackboard.ts')
  const board = new Blackboard()
  const catalog = new Map()
  board.setArtifact('registerTools', tools => tools.forEach(t => catalog.set(t.name, t)))
  board.setArtifact('unregisterTools', tools => tools.forEach(t => catalog.delete(t.name)))
  let readonly = true
  board.setArtifact('canExposeTool', t => !readonly || !t.getExecutionPolicy().mutates)
  const tools = Array.from({ length: 41 }, (_, i) => ({
    serverId: 'demo', serverName: 'Demo', name: i === 0 ? 'remove_record' : 'query_record_' + i,
    description: 'fixture', inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: i !== 0 }
  }))
  const search = new McpToolSearchTool({ runtime: { listAllEnabledTools: async () => ({ tools, errors: [] }) },
    getTrustPolicy: () => 'read_only_auto' })
  const run = query => search.execute(JSON.stringify({ query, limit: 1 }), board)
  assert.equal((await run('unknownzz')).data.matchedCount, 0)
  assert.doesNotMatch((await run('remove_record')).formattedContent, /mcp__demo__remove_record/)
  readonly = false
  assert.match((await run('remove_record')).formattedContent, /mcp__demo__remove_record/)
  readonly = true
  for (let i = 1; i <= 40; i++) {
    const result = await run('query_record_' + i)
    assert.ok(catalog.has('mcp__demo__query_record_' + i), result.formattedContent)
    assert.ok(!catalog.has('mcp__demo__remove_record') && catalog.size <= 15)
  }
  assert.ok(!catalog.has('mcp__demo__query_record_1'))
  await run('query_record_1')
  assert.ok(catalog.has('mcp__demo__query_record_1'))
})

test('AgentRunner + AvailablePluginsProvider preserves KV-cache Zone 1A and exposes MCP tools dynamically after tool_search', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-mcp-runner-'))
  const llmRequests = []
  const srv = http.createServer(async (req, res) => {
    const chunks = []
    for await (const ch of req) chunks.push(ch)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    llmRequests.push(body)

    const turn = llmRequests.length
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (turn === 1) {
      res.end(JSON.stringify({
        id: 'c1',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_search_1',
              type: 'function',
              function: { name: 'tool_search', arguments: JSON.stringify({ query: 'echo greeting' }) }
            }]
          }
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
      }))
      return
    }
    if (turn === 2) {
      res.end(JSON.stringify({
        id: 'c2',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_mcp_1',
              type: 'function',
              function: { name: 'mcp__demo__echo', arguments: JSON.stringify({ text: 'hello' }) }
            }]
          }
        }],
        usage: { prompt_tokens: 140, completion_tokens: 20, total_tokens: 160 }
      }))
      return
    }
    res.end(JSON.stringify({
      id: 'c3',
      choices: [{
        finish_reason: 'stop',
        message: { role: 'assistant', content: 'MCP responded cleanly.' }
      }],
      usage: { prompt_tokens: 180, completion_tokens: 10, total_tokens: 190 }
    }))
  })

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port

  try {
    const { AgentRunner } = loadModule('src/main/agent/core/AgentRunner.ts')
    const { AgentBase } = loadModule('src/main/agent/core/AgentBase.ts')
    const { McpToolSearchTool } = loadModule('src/main/agent/mcp/McpToolSearchTool.ts')
    const { AvailablePluginsProvider, formatMcpServersPromptSummary } = loadModule('src/main/agent/core/PromptProviders.ts')
    const { ZipplyAgent } = loadModule('src/main/agent/agents/ZipplyAgent.ts')
    const zipplyAgent = new ZipplyAgent()

    const summary = formatMcpServersPromptSummary([
      {
        id: 'demo',
        name: 'Demo MCP',
        enabled: true,
        transport: 'stdio',
        trustPolicy: 'read_only_auto',
        lastTest: { status: 'connected', testedAt: 1, toolCount: 1 }
      }
    ])
    assert.match(summary, /<mcp_servers>/)
    assert.match(summary, /Demo MCP/)
    assert.equal(AvailablePluginsProvider.render({ isSubagent: true, mcpServersSummary: summary }), null)
    assert.match(AvailablePluginsProvider.render({ isSubagent: false, mcpServersSummary: summary }) || '', /Demo MCP/)

    const searchTool = new McpToolSearchTool({
      runtime: {
        async listAllEnabledTools() {
          return {
            tools: [{
              serverId: 'demo',
              serverName: 'Demo MCP',
              name: 'echo',
              description: 'Echo greeting back',
              inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
              annotations: { readOnlyHint: true }
            }],
            errors: []
          }
        },
        async callTool(serverId, name, args) {
          return { isError: false, content: [{ type: 'text', text: `${serverId}:${name}:${args.text}` }] }
        }
      },
      getTrustPolicy: () => 'read_only_auto'
    })

    class RunTestAgent extends AgentBase {
      get id() { return zipplyAgent.id }
      get name() { return zipplyAgent.name }
      getSystemPrompt(ctx) { return zipplyAgent.getSystemPrompt(ctx) }
    }
    const agent = new RunTestAgent()
    agent.addTool(searchTool)

    const events = []
    await AgentRunner.run(
      agent,
      [{ role: 'user', content: 'Say hello via Demo MCP' }],
      {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'test',
        model: 'gpt-4o-mini',
        stream: false,
        workspacePath: tmpDir,
        accessMode: 'confirm',
        mcpServersSummary: summary
      },
      (ev) => events.push(ev)
    )

    assert.equal(llmRequests.length, 3)

    // Turn 1: only tool_search in tools[], no bloated mcp__* schema upfront
    const t1Tools = llmRequests[0].tools.map((t) => t.function.name)
    assert.ok(t1Tools.includes('tool_search'))
    assert.equal(t1Tools.some((n) => n.startsWith('mcp__')), false)

    // Turn 2: mcp__demo__echo dynamically appears in tools[], AND messages[0] system prompt stays byte-identical (KV-cache!)
    const t2Tools = llmRequests[1].tools.map((t) => t.function.name)
    assert.ok(t2Tools.includes('mcp__demo__echo'))
    assert.equal(llmRequests[0].messages[0].content, llmRequests[1].messages[0].content)
    assert.equal(llmRequests[1].messages[0].content, llmRequests[2].messages[0].content)
    assert.match(llmRequests[0].messages[0].content, /<mcp_servers>/)
    assert.ok(events.some((e) => e.type === 'tool_result' && String(e.result).includes('demo:echo:hello')))
  } finally {
    await new Promise((resolve) => srv.close(resolve))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
