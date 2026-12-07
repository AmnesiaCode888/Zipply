const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const fs = require('node:fs')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')

function loadSharedMcp() {
  const result = buildSync({
    entryPoints: [path.resolve(__dirname, '../src/shared/mcp.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(__dirname, 'virtual-shared-mcp.cjs'), module)
  mod.filename = mod.id
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('splitCommandLineArgs handles quoted Windows paths and flags cleanly', () => {
  const { splitCommandLineArgs } = loadSharedMcp()
  assert.deepEqual(
    splitCommandLineArgs('"C:\\Program Files\\nodejs\\npx.cmd" -y @modelcontextprotocol/server-filesystem "C:\\Users\\Alice\\My Project"'),
    {
      command: 'C:\\Program Files\\nodejs\\npx.cmd',
      args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\Users\\Alice\\My Project']
    }
  )
  assert.deepEqual(splitCommandLineArgs("  uvx   mcp-server-sqlite --db-path './data/app.db' "), {
    command: 'uvx',
    args: ['mcp-server-sqlite', '--db-path', './data/app.db']
  })
})

test('isLikelySecretKey detects auth headers and secret env names without false positives', () => {
  const { isLikelySecretKey } = loadSharedMcp()
  assert.equal(isLikelySecretKey('Authorization'), true)
  assert.equal(isLikelySecretKey('x-api-key'), true)
  assert.equal(isLikelySecretKey('GITHUB_PERSONAL_ACCESS_TOKEN'), true)
  assert.equal(isLikelySecretKey('DATABASE_URL'), true)
  assert.equal(isLikelySecretKey('Accept'), false)
  assert.equal(isLikelySecretKey('NODE_ENV'), false)
  assert.equal(isLikelySecretKey('WORKSPACE_DIR'), false)
})

test('validateMcpHttpUrl validates protocols and distinguishes local vs insecure remote HTTP', () => {
  const { validateMcpHttpUrl } = loadSharedMcp()
  assert.deepEqual(validateMcpHttpUrl('https://mcp.context7.com/mcp'), {
    ok: true,
    url: 'https://mcp.context7.com/mcp',
    isInsecureRemote: false
  })
  assert.deepEqual(validateMcpHttpUrl('http://127.0.0.1:8080/mcp'), {
    ok: true,
    url: 'http://127.0.0.1:8080/mcp',
    isInsecureRemote: false
  })
  assert.deepEqual(validateMcpHttpUrl('http://example.com/mcp'), {
    ok: true,
    url: 'http://example.com/mcp',
    isInsecureRemote: true
  })
  assert.equal(validateMcpHttpUrl('file:///etc/passwd').ok, false)
  assert.equal(validateMcpHttpUrl('javascript:alert(1)').ok, false)
  assert.equal(validateMcpHttpUrl('not a url').ok, false)
})

test('parseMcpServersJson imports mcpServers, VS Code servers, and single server configs', () => {
  const { parseMcpServersJson } = loadSharedMcp()

  const claudeFormat = parseMcpServersJson(JSON.stringify({
    mcpServers: {
      context7: {
        url: 'https://mcp.context7.com/mcp',
        headers: {
          Authorization: 'Bearer ctx7-secret',
          Accept: 'application/json'
        }
      },
      filesystem: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\Repo'],
        env: {
          GITHUB_TOKEN: 'ghp_123',
          NODE_ENV: 'production'
        }
      }
    }
  }))

  assert.equal(claudeFormat.servers.length, 2)
  assert.equal(claudeFormat.warnings.length, 0)

  const ctx7 = claudeFormat.servers[0]
  assert.equal(ctx7.name, 'context7')
  assert.equal(ctx7.transport, 'http')
  assert.equal(ctx7.url, 'https://mcp.context7.com/mcp')
  assert.deepEqual(ctx7.headers, [
    { key: 'Authorization', value: 'Bearer ctx7-secret', isSecret: true },
    { key: 'Accept', value: 'application/json', isSecret: false }
  ])

  const fsSrv = claudeFormat.servers[1]
  assert.equal(fsSrv.name, 'filesystem')
  assert.equal(fsSrv.transport, 'stdio')
  assert.equal(fsSrv.command, 'npx')
  assert.deepEqual(fsSrv.args, ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\Repo'])
  assert.deepEqual(fsSrv.env, [
    { key: 'GITHUB_TOKEN', value: 'ghp_123', isSecret: true },
    { key: 'NODE_ENV', value: 'production', isSecret: false }
  ])

  const vsCodeFormat = parseMcpServersJson(JSON.stringify({
    servers: {
      linear: {
        type: 'http',
        url: 'https://mcp.linear.app/mcp'
      }
    }
  }))
  assert.equal(vsCodeFormat.servers.length, 1)
  assert.equal(vsCodeFormat.servers[0].name, 'linear')
  assert.equal(vsCodeFormat.servers[0].transport, 'http')

  const singleObj = parseMcpServersJson(JSON.stringify({
    url: 'https://api.githubcopilot.com/mcp/',
    headers: { Authorization: 'Bearer tok' }
  }))
  assert.equal(singleObj.servers.length, 1)
  assert.equal(singleObj.servers[0].transport, 'http')
  assert.ok(singleObj.servers[0].name.length > 0)
})

test('deriveMcpServerName produces clean readable names from URLs and commands', () => {
  const { deriveMcpServerName } = loadSharedMcp()
  assert.equal(deriveMcpServerName({ transport: 'http', url: 'https://mcp.context7.com/mcp' }), 'Context7')
  assert.equal(deriveMcpServerName({ transport: 'http', url: 'https://api.githubcopilot.com/mcp/' }), 'GitHub Copilot')
  assert.equal(deriveMcpServerName({ transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] }), 'Filesystem')
})

test('McpConfigStore persists configs atomically, encrypts secrets in SecretStore, and masks them in public view', () => {
  const storeBuild = buildSync({
    entryPoints: [path.resolve(__dirname, '../src/main/services/mcp/McpConfigStore.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(__dirname, 'virtual-mcp-store.cjs'), module)
  mod.filename = mod.id
  mod.paths = module.paths
  mod._compile(storeBuild.outputFiles[0].text, mod.filename)
  const { McpConfigStore } = mod.exports

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-mcp-store-'))
  try {
    const secretMap = new Map()
    const secrets = {
      get: (key) => secretMap.get(key) || '',
      set: (key, val) => {
        if (val) secretMap.set(key, val)
        else secretMap.delete(key)
      }
    }

    const store = new McpConfigStore(tmpDir, secrets)
    const created = store.upsertServer({
      name: 'Linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      headers: [
        { key: 'Authorization', value: 'Bearer lin_secret_123', isSecret: true },
        { key: 'X-Workspace', value: 'eng', isSecret: false }
      ]
    })

    assert.equal(created.name, 'Linear')
    assert.deepEqual(created.headers, [
      { key: 'Authorization', isSecret: true, hasValue: true },
      { key: 'X-Workspace', value: 'eng', isSecret: false, hasValue: true }
    ])

    // Verify raw file on disk never stores the secret value
    const rawDisk = fs.readFileSync(path.join(tmpDir, 'mcp-servers.json'), 'utf8')
    assert.equal(rawDisk.includes('lin_secret_123'), false)
    assert.equal(secretMap.get(`mcp:${created.id}:hdr:authorization`), 'Bearer lin_secret_123')

    // Updating non-secret metadata preserves existing encrypted secret
    const updated = store.upsertServer({
      id: created.id,
      name: 'Linear Prod',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      headers: [
        { key: 'Authorization', isSecret: true },
        { key: 'X-Workspace', value: 'platform', isSecret: false }
      ]
    })
    assert.equal(updated.name, 'Linear Prod')
    assert.equal(updated.headers[0].hasValue, true)
    assert.equal(updated.headers[0].value, undefined)

    const resolved = store.getResolved(created.id)
    assert.equal(resolved.headers.Authorization, 'Bearer lin_secret_123')
    assert.equal(resolved.headers['X-Workspace'], 'platform')

    // Deleting server scrubs all its secrets from SecretStore
    assert.equal(store.deleteServer(created.id), true)
    assert.equal(secretMap.size, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('McpIpcHandler validates mainFrame origin and handles list/save/toggle/import/test/delete', async () => {
  const handlerBuild = buildSync({
    entryPoints: [path.resolve(__dirname, '../src/main/ipc/McpIpcHandler.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(__dirname, 'virtual-mcp-ipc.cjs'), module)
  mod.filename = mod.id
  mod.paths = module.paths
  const origLoad = Module._load
  const handlers = new Map()
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        ipcMain: {
          handle: (ch, fn) => handlers.set(ch, fn)
        }
      }
    }
    return origLoad.call(this, request, parent, isMain)
  }
  try {
    mod._compile(handlerBuild.outputFiles[0].text, mod.filename)
  } finally {
    Module._load = origLoad
  }

  const { McpIpcHandler } = mod.exports
  const storeBuild = buildSync({
    entryPoints: [path.resolve(__dirname, '../src/main/services/mcp/McpConfigStore.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const storeMod = new Module(path.resolve(__dirname, 'virtual-mcp-store2.cjs'), module)
  storeMod.filename = storeMod.id
  storeMod.paths = module.paths
  storeMod._compile(storeBuild.outputFiles[0].text, storeMod.filename)
  const { McpConfigStore } = storeMod.exports

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-mcp-ipc-'))
  try {
    const secretMap = new Map()
    const store = new McpConfigStore(tmpDir, {
      get: k => secretMap.get(k) || '',
      set: (k, v) => { if (v) secretMap.set(k, v); else secretMap.delete(k) }
    })
    const probeStub = async () => ({ status: 'connected', testedAt: Date.now(), toolCount: 1, tools: [{ name: 'ping' }] })
    new McpIpcHandler(store, probeStub).register()

    const mainFrame = {}
    const okEvent = { senderFrame: mainFrame, sender: { mainFrame } }
    const badEvent = { senderFrame: {}, sender: { mainFrame } }

    await assert.rejects(() => handlers.get('mcp:list')(badEvent), /Недопустимый источник/)

    const saved = await handlers.get('mcp:saveServer')(okEvent, {
      name: 'Demo',
      transport: 'http',
      url: 'https://mcp.example.com/mcp'
    })
    assert.equal(saved.id, 'demo')

    const toggled = await handlers.get('mcp:toggleServer')(okEvent, { id: 'demo', enabled: false })
    assert.equal(toggled.enabled, false)

    const tested = await handlers.get('mcp:testServer')(okEvent, { id: 'demo' })
    assert.equal(tested.lastTest.status, 'connected')
    assert.equal(tested.lastTest.toolCount, 1)

    const del = await handlers.get('mcp:deleteServer')(okEvent, { id: 'demo' })
    assert.deepEqual(del, { ok: true })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
