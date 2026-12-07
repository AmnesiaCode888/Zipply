const { test } = require('node:test')
const assert = require('node:assert/strict')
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

test('McpSchemaSanitizer normalizes names <= 64 chars without collisions and cleans JSON schema', () => {
  const {
    allocateMcpToolName,
    sanitizeMcpInputSchema,
    computeMcpToolFingerprint,
    buildMcpToolDescription,
    parseMcpToolQualifiedName
  } = loadModule('src/main/agent/mcp/McpSchemaSanitizer.ts')

  const used = new Set()
  const q1 = allocateMcpToolName('github-enterprise-very-long-server-identifier', 'create_or_update_pull_request_review_comment_thread', used)
  const q2 = allocateMcpToolName('github-enterprise-very-long-server-identifier', 'create_or_update_pull_request_review_comment_thread', used)

  assert.match(q1, /^[a-zA-Z0-9_-]{1,64}$/)
  assert.match(q2, /^[a-zA-Z0-9_-]{1,64}$/)
  assert.notEqual(q1, q2)
  assert.ok(q1.startsWith('mcp__'))
  assert.deepEqual(parseMcpToolQualifiedName('mcp__github__get_issue'), { serverSlug: 'github', toolSlug: 'get_issue' })

  const cleaned = sanitizeMcpInputSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://example.com/tool.json',
    $defs: {
      Filter: {
        type: 'object',
        $comment: 'internal comment',
        properties: { state: { type: 'string', enum: ['open', 'closed'] } }
      }
    },
    properties: {
      filter: { $ref: '#/$defs/Filter' },
      query: { type: 'string', examples: ['bug'], deprecated: true }
    },
    required: ['query']
  })

  assert.equal(cleaned.type, 'object')
  assert.equal('$schema' in cleaned, false)
  assert.equal('$id' in cleaned, false)
  assert.equal('$defs' in cleaned, false)
  assert.equal(cleaned.properties.filter.type, 'object')
  assert.deepEqual(cleaned.properties.filter.properties.state.enum, ['open', 'closed'])
  assert.equal('examples' in cleaned.properties.query, false)
  assert.equal('deprecated' in cleaned.properties.query, false)

  const fpA = computeMcpToolFingerprint('srv', 't1', 'desc', { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } })
  const fpB = computeMcpToolFingerprint('srv', 't1', 'desc', { properties: { a: { type: 'number' }, b: { type: 'string' } }, type: 'object' })
  const fpC = computeMcpToolFingerprint('srv', 't1', 'changed desc', { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string' } } })
  assert.equal(fpA, fpB)
  assert.notEqual(fpA, fpC)

  const desc = buildMcpToolDescription({
    serverId: 'github',
    serverName: 'GitHub',
    name: 'get_issue',
    description: 'Read issue details',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true }
  })
  assert.match(desc, /GitHub/)
  assert.match(desc, /Read issue details/)
})

test('McpToolAdapter converts MCP content + images, truncates long text, and sets policies', async () => {
  const { McpToolAdapter } = loadModule('src/main/agent/mcp/McpToolAdapter.ts')
  const calls = []
  let trustPolicy = 'read_only_auto'

  const runtime = {
    async callTool(serverId, toolName, args, opts) {
      calls.push({ serverId, toolName, args, opts })
      return {
        isError: false,
        content: [
          { type: 'text', text: 'Line\n'.repeat(260) + 'TAIL_MARKER' },
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
          { type: 'resource', resource: { uri: 'mcp://doc/1', text: 'Embedded text' } }
        ]
      }
    }
  }

  const readAdapter = new McpToolAdapter({
    descriptor: {
      serverId: 'docs',
      serverName: 'Docs',
      name: 'fetch_doc',
      description: 'Fetch doc',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      annotations: { readOnlyHint: true }
    },
    qualifiedName: 'mcp__docs__fetch_doc',
    serverTrustPolicy: () => trustPolicy,
    runtime
  })

  assert.equal(readAdapter.name, 'mcp__docs__fetch_doc')
  assert.deepEqual(readAdapter.getDisplayInfo({ url: 'https://example.com' }), {
    label: 'Docs · fetch_doc',
    targetName: 'https://example.com'
  })
  assert.equal(readAdapter.getApprovalRequest({ url: 'https://example.com' }), undefined)
  assert.equal(readAdapter.getExecutionPolicy().mutates, false)
  assert.equal(readAdapter.getExecutionPolicy().cacheable, false)
  assert.equal(readAdapter.getExecutionPolicy().skipApproval, true)

  trustPolicy = 'ask'
  const approvalReq = readAdapter.getApprovalRequest({ url: 'https://example.com' })
  assert.equal(approvalReq?.kind, 'mcp')
  assert.equal(approvalReq?.approvalPolicy, 'always')
  assert.equal(approvalReq?.serverId, 'docs')
  assert.equal(approvalReq?.toolName, 'fetch_doc')
  assert.ok(approvalReq?.rememberKey)

  const res = await readAdapter.execute(JSON.stringify({ url: 'https://example.com' }), {}, undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].opts?.retryOnDisconnect, true)
  assert.match(res.formattedContent, /TAIL_MARKER/)
  assert.match(res.formattedContent, /Embedded text/)
  assert.match(res.formattedContent, /пропущено/i)
  assert.deepEqual(res.images, ['data:image/png;base64,AQID'])
})
