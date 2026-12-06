const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('TavilySearchTool validates inputs and declares parallel-safe web policy', () => {
  const { TavilySearchTool } = load('src/main/agent/tools/TavilySearchTool.ts')
  const tool = new TavilySearchTool()

  assert.equal(tool.name, 'web_search')
  assert.deepEqual(tool.getExecutionPolicy(), {
    domain: 'web',
    mutates: false,
    parallelSafe: true,
    cacheable: true,
    skipApproval: true
  })
  assert.deepEqual(tool.getDisplayInfo({ query: 'electron 35 release' }), {
    label: 'Ищу в интернете',
    targetName: 'electron 35 release'
  })

  assert.match(tool.validate('{}') || '', /query/i)
  assert.match(tool.validate(JSON.stringify({ query: 'ok', max_results: 20 })) || '', /max_results/i)
  assert.match(tool.validate(JSON.stringify({ query: 'ok', search_depth: 'ultra' })) || '', /search_depth/i)
  assert.equal(
    tool.validate(JSON.stringify({
      query: 'zipply electron',
      search_depth: 'advanced',
      topic: 'news',
      max_results: 3,
      time_range: 'week',
      include_domains: ['github.com']
    })),
    null
  )
})

test('TavilySearchTool resolves key priority (config > workspace .tavily > env) and formats compact results', async () => {
  const { TavilySearchTool } = load('src/main/agent/tools/TavilySearchTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-tavily-'))
  const prevEnv = process.env.TAVILY_API_KEY
  delete process.env.TAVILY_API_KEY

  try {
    // 1. No key anywhere -> clear error guidance
    const tool = new TavilySearchTool()
    const noKeyBoard = new Blackboard()
    noKeyBoard.setArtifact('config', { workspacePath: dir })
    const missing = await tool.execute(JSON.stringify({ query: 'test' }), noKeyBoard)
    assert.equal(missing.error, true)
    assert.match(missing.formattedContent, /\.tavily|Tavily/i)

    // 2. .tavily file in workspace (TAVILY_API_KEY=... format)
    await fs.writeFile(path.join(dir, '.tavily'), '# comment\nTAVILY_API_KEY=tvly-from-file\n')
    const captured = []
    const mockedTool = new TavilySearchTool(async (url, init) => {
      captured.push({ url, body: JSON.parse(init.body) })
      return Response.json({
        answer: 'Краткий ответ Tavily.',
        results: [
          {
            title: 'Zipply Docs',
            url: 'https://example.com/docs',
            content: 'A'.repeat(600),
            score: 0.98
          }
        ]
      })
    })

    const fileBoard = new Blackboard()
    fileBoard.setArtifact('config', { workspacePath: dir })
    const fromFile = await mockedTool.execute(
      JSON.stringify({ query: 'zipply docs', max_results: 4, include_domains: ['example.com'] }),
      fileBoard
    )
    assert.equal(fromFile.success, true)
    assert.equal(captured[0].url, 'https://api.tavily.com/search')
    assert.equal(captured[0].body.api_key, 'tvly-from-file')
    assert.equal(captured[0].body.max_results, 4)
    assert.deepEqual(captured[0].body.include_domains, ['example.com'])
    assert.match(fromFile.formattedContent, /Краткий ответ Tavily/)
    assert.match(fromFile.formattedContent, /https:\/\/example\.com\/docs/)
    assert.ok(fromFile.formattedContent.length < 700)
    assert.deepEqual(fromFile.data, { toolIcon: 'search', query: 'zipply docs', resultCount: 1 })

    // 3. Config tavilyKey overrides .tavily file
    const cfgBoard = new Blackboard()
    cfgBoard.setArtifact('config', { workspacePath: dir, tavilyKey: 'tvly-from-settings' })
    await mockedTool.execute(JSON.stringify({ query: 'override' }), cfgBoard)
    assert.equal(captured[1].body.api_key, 'tvly-from-settings')
  } finally {
    if (prevEnv !== undefined) process.env.TAVILY_API_KEY = prevEnv
    else delete process.env.TAVILY_API_KEY
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('ZipplyAgent registers web_search alongside stage_message', () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const agent = new ZipplyAgent()
  assert.ok(agent.getHandler('web_search'))
  assert.ok(agent.getHandler('stage_message'))
})

test('TavilySearchTool (web_search) routes Zipply OAuth mode to /api/code/tools/search without Tavily key', async () => {
  const { TavilySearchTool } = load('src/main/agent/tools/TavilySearchTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const captured = []
  const tool = new TavilySearchTool(async (url, init) => {
    captured.push({ url: String(url), body: JSON.parse(init.body) })
    return Response.json({
      query: 'zipply oauth',
      sources: [
        { title: 'Zipply Docs', url: 'https://web.zipply.my/docs', domain: 'web.zipply.my' }
      ],
      snippets: 'OAuth 2.0 + PKCE flow details.'
    })
  })

  const board = new Blackboard()
  board.setArtifact('config', { authMode: 'zipply' })
  const res = await tool.execute(JSON.stringify({ query: 'zipply oauth' }), board)
  assert.equal(res.success, true)
  assert.equal(captured[0].url, 'https://api.zipply.my/api/code/tools/search')
  assert.deepEqual(captured[0].body, { query: 'zipply oauth' })
  assert.match(res.formattedContent, /OAuth 2\.0 \+ PKCE/)
  assert.match(res.formattedContent, /https:\/\/web\.zipply\.my\/docs/)
  assert.deepEqual(res.data, { toolIcon: 'search', query: 'zipply oauth', resultCount: 1 })
})

test('VoiceQaPipeline.searchWeb reuses WebSearchClient in Zipply OAuth mode', async () => {
  const { VoiceQaPipeline } = load('src/main/services/voice/VoiceQaPipeline.ts')
  const captured = []
  const pipeline = new VoiceQaPipeline({
    fetchImpl: async (url, init) => {
      captured.push({ url: String(url), body: JSON.parse(init.body) })
      return Response.json({
        query: 'погода в Москве',
        sources: [{ title: 'Погода', url: 'https://weather.example', domain: 'weather.example' }],
        snippets: 'Ясно, +15°C.'
      })
    }
  })

  const controller = new AbortController()
  const out = await pipeline.searchWeb('погода в Москве', { authMode: 'zipply' }, undefined, controller.signal)
  assert.equal(captured[0].url, 'https://api.zipply.my/api/code/tools/search')
  assert.match(out.context || '', /Ясно, \+15°C/)
})
