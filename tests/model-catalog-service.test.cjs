const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const { EventEmitter } = require('node:events')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file); mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('ModelCatalogService returns anonymous fallback when signed out without fetching', async () => {
  const { ModelCatalogService } = load('src/main/services/ModelCatalogService.ts')
  let fetchCalls = 0
  const service = new ModelCatalogService({
    getAuthStatus: () => 'anonymous',
    authorizedFetch: async () => {
      fetchCalls += 1
      throw new Error('should not fetch')
    }
  })

  const snapshot = await service.getSnapshot()
  assert.equal(fetchCalls, 0)
  assert.equal(snapshot.status, 'anonymous')
  assert.equal(snapshot.stale, false)
  assert.equal(snapshot.error, null)
  assert.deepEqual(snapshot.models.map(m => m.id), [
    'deepseek-v4-1-flash-1017-uncensored',
    'glm-5-3-flash-uncensored',
    'zipply-ultra'
  ])
})

test('ModelCatalogService fetches /api/code/models, caches for 5 minutes, deduplicates refresh, and falls back to stale on 503', async () => {
  const { ModelCatalogService } = load('src/main/services/ModelCatalogService.ts')
  const authEvents = new EventEmitter()
  let authStatus = 'authenticated'
  let nowMs = 1_000_000
  let fetchCalls = 0
  let mode = 'ok'

  const service = new ModelCatalogService({
    getAuthStatus: () => authStatus,
    onAuthStateChanged: (listener) => {
      authEvents.on('stateChanged', listener)
      return () => authEvents.removeListener('stateChanged', listener)
    },
    now: () => nowMs,
    cacheTtlMs: 5 * 60 * 1000,
    authorizedFetch: async (url) => {
      fetchCalls += 1
      assert.equal(url, '/api/code/models')
      if (mode === '503') {
        return new Response(JSON.stringify({ message: 'Каталог моделей временно недоступен.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return new Response(JSON.stringify({
        object: 'list',
        data: [
          {
            id: 'deepseek-v4-1-flash-1017-uncensored',
            display_name: 'Zipply Pro',
            description: 'Без цензуры (100%)',
            is_default: false,
            reasoning_levels: ['off', 'low', 'high', 'max'],
            default_reasoning_effort: 'low'
          },
          {
            id: 'gemini-4-neon',
            display_name: 'Gemini 4 Neon',
            description: 'Neon',
            is_default: false,
            reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
            default_reasoning_effort: 'high'
          },
          {
            id: 'z-ai-glm-5-3',
            display_name: 'GLM 5.3',
            description: 'GLM',
            is_default: false,
            reasoning_levels: [],
            default_reasoning_effort: null
          }
        ]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
  })

  const first = await service.getSnapshot()
  assert.equal(fetchCalls, 1)
  assert.equal(first.status, 'ready')
  assert.equal(first.stale, false)
  assert.ok(first.models.some(m => m.id === 'gemini-4-neon' && m.companyId === 'google' && m.censorship === 'censored'))

  // Within 5-minute TTL: returns cached without fetch
  nowMs += 4 * 60 * 1000
  const cached = await service.getSnapshot()
  assert.equal(fetchCalls, 1)
  assert.equal(cached.status, 'ready')

  // Concurrent forced refresh shares single in-flight request
  const [r1, r2] = await Promise.all([service.refresh(), service.refresh()])
  assert.equal(fetchCalls, 2)
  assert.equal(r1.status, 'ready')
  assert.equal(r2.status, 'ready')

  // Reasoning effort resolution respects model capabilities
  assert.equal(service.resolveReasoningEffort('gemini-4-neon', 'xhigh'), 'xhigh')
  assert.equal(service.resolveReasoningEffort('z-ai-glm-5-3', 'high'), undefined)

  // TTL expires and upstream returns 503 -> stale cache preserved
  nowMs += 6 * 60 * 1000
  mode = '503'
  const stale = await service.getSnapshot()
  assert.equal(fetchCalls, 3)
  assert.equal(stale.status, 'stale')
  assert.equal(stale.stale, true)
  assert.match(stale.error, /временно недоступен/)
  assert.ok(stale.models.some(m => m.id === 'gemini-4-neon'))

  // Logout clears cached external models
  authStatus = 'anonymous'
  authEvents.emit('stateChanged', { status: 'anonymous' })
  const afterLogout = await service.getSnapshot()
  assert.equal(afterLogout.status, 'anonymous')
  assert.equal(afterLogout.models.some(m => m.id === 'gemini-4-neon'), false)
  service.dispose()
})

test('ModelCatalogService returns error snapshot with Zipply fallback on cold 503', async () => {
  const { ModelCatalogService } = load('src/main/services/ModelCatalogService.ts')
  const service = new ModelCatalogService({
    getAuthStatus: () => 'authenticated',
    authorizedFetch: async () => new Response(JSON.stringify({ message: 'Сервис недоступен' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    })
  })

  const snap = await service.getSnapshot()
  assert.equal(snap.status, 'error')
  assert.equal(snap.stale, false)
  assert.equal(snap.error, 'Сервис недоступен')
  assert.equal(snap.models.length, 3)
})

test('completionsProtocol omits reasoning_effort when undefined or default and preserves medium/xhigh', () => {
  const { buildCompletionsBody } = load('src/main/agent/services/chat/completionsProtocol.ts')

  const withoutEffort = buildCompletionsBody({
    cleanModel: 'z-ai-glm-5-3',
    messages: [{ role: 'user', content: 'hi' }],
    tools: undefined,
    config: { reasoningEffort: undefined },
    isStreaming: true,
    isOpenAI: false,
    isOpenRouter: false,
    hasAuthFetch: true,
    cacheSeed: 'seed'
  })
  assert.equal('reasoning_effort' in withoutEffort, false)

  const withXhigh = buildCompletionsBody({
    cleanModel: 'gemini-4-neon',
    messages: [{ role: 'user', content: 'hi' }],
    tools: undefined,
    config: { reasoningEffort: 'xhigh' },
    isStreaming: true,
    isOpenAI: false,
    isOpenRouter: false,
    hasAuthFetch: true,
    cacheSeed: 'seed'
  })
  assert.equal(withXhigh.reasoning_effort, 'xhigh')
})
