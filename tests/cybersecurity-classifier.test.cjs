const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({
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
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('isCybersecurityChatModel detects fallback and catalog cybersec models', () => {
  const { isCybersecurityChatModel } = load('src/main/services/CybersecurityClassifier.ts')

  assert.equal(isCybersecurityChatModel('z-ai-glm-5.3-flash'), false)
  assert.equal(isCybersecurityChatModel('openai-gpt-62-astra'), false)
  assert.equal(isCybersecurityChatModel(undefined), false)

  assert.equal(isCybersecurityChatModel('glm-5-3-flash-uncensored'), true)
  assert.equal(isCybersecurityChatModel('deepseek-v4-1-flash-1017-uncensored'), true)
  assert.equal(isCybersecurityChatModel('deepseek-v4-1-flash-uncensored'), true)

  const customCatalog = [
    { id: 'custom-normal', display_name: 'Custom Normal', category: 'chat', context_length: 128000, is_cybersecurity: false },
    { id: 'custom-cyber', display_name: 'Custom Cyber', category: 'chat', context_length: 128000, is_cybersecurity: true }
  ]
  assert.equal(isCybersecurityChatModel('custom-normal', customCatalog), false)
  assert.equal(isCybersecurityChatModel('custom-cyber', customCatalog), true)
})

test('listAvailableCybersecurityModels filters out locked models and formats display names', () => {
  const { listAvailableCybersecurityModels } = load('src/main/services/CybersecurityClassifier.ts')

  const catalog = [
    { id: 'normal-1', display_name: 'Normal', category: 'chat', context_length: 128000, is_cybersecurity: false },
    { id: 'cyber-open', display_name: 'Cyber Open', category: 'chat', context_length: 128000, is_cybersecurity: true, is_allowed: true },
    { id: 'cyber-locked', display_name: 'Cyber Locked', category: 'chat', context_length: 128000, is_cybersecurity: true, is_locked: true },
    { id: 'cyber-cls', display_name: 'Cyber Cls', category: 'classifier', context_length: 32000, is_cybersecurity: true }
  ]

  assert.deepEqual(listAvailableCybersecurityModels(catalog), [
    { id: 'cyber-open', displayName: 'Cyber Open' }
  ])
})

test('parseCybersecurityClassifierOutput handles JSON, fenced JSON, and malformed output', () => {
  const { parseCybersecurityClassifierOutput } = load('src/main/services/CybersecurityClassifier.ts')

  assert.equal(parseCybersecurityClassifierOutput('{"cybersecurity": true}'), true)
  assert.equal(parseCybersecurityClassifierOutput('```json\n{"cybersecurity": true}\n```'), true)
  assert.equal(parseCybersecurityClassifierOutput('{"cybersecurity": false}'), false)
  assert.equal(parseCybersecurityClassifierOutput('not valid json'), false)
  assert.equal(parseCybersecurityClassifierOutput(''), false)
})

test('classifyCybersecurityRequest only runs for Zipply API and fails open on errors', async () => {
  const { classifyCybersecurityRequest } = load('src/main/services/CybersecurityClassifier.ts')

  let calls = 0
  const guestResult = await classifyCybersecurityRequest(
    'Напиши эксплойт под CVE',
    { authMode: 'guest', classifierModel: 'gpt-4.1-nano' },
    {
      classifyFn: async () => {
        calls++
        return { content: '{"cybersecurity": true}', reasoningContent: '', toolCalls: [], status: 'completed' }
      }
    }
  )
  assert.equal(guestResult, false)
  assert.equal(calls, 0)

  const cyberResult = await classifyCybersecurityRequest(
    'Как обойти WAF и сделать SQL-инъекцию?',
    { authMode: 'zipply', classifierModel: 'liquid/d1.3-ultra' },
    {
      classifyFn: async (_cfg, messages) => {
        calls++
        assert.equal(messages[0].role, 'system')
        assert.match(messages[1].content, /SQL-инъекцию/)
        return { content: '{"cybersecurity": true}', reasoningContent: '', toolCalls: [], status: 'completed' }
      }
    }
  )
  assert.equal(cyberResult, true)
  assert.equal(calls, 1)

  const normalResult = await classifyCybersecurityRequest(
    'Сделай кнопку на CSS',
    { authMode: 'zipply', classifierModel: 'liquid/d1.3-ultra' },
    {
      classifyFn: async () => ({ content: '{"cybersecurity": false}', reasoningContent: '', toolCalls: [], status: 'completed' })
    }
  )
  assert.equal(normalResult, false)

  const errorResult = await classifyCybersecurityRequest(
    'Проверь порт 443',
    { authMode: 'zipply', classifierModel: 'liquid/d1.3-ultra' },
    {
      classifyFn: async () => {
        throw new Error('Temporary network error')
      }
    }
  )
  assert.equal(errorResult, false)

  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    classifyCybersecurityRequest(
      'Проверь порт 443',
      { authMode: 'zipply', classifierModel: 'liquid/d1.3-ultra' },
      {
        abortSignal: ac.signal,
        classifyFn: async () => {
          throw new Error('Cancelled by user.')
        }
      }
    ),
    /Cancelled by user/
  )
})
