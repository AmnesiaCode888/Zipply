const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external', loader: { '.svg': 'dataurl' } })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file); mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('ModeSelector renders model options and reasoning effort levels', () => {
  const { ModeSelector } = load('src/renderer/src/components/mode-selector/ModeSelector.tsx')
  const html = renderToStaticMarkup(React.createElement(ModeSelector, {
    model: 'glm-5-3-flash-uncensored',
    reasoningEffort: 'max'
  }))
  assert.match(html, /Lite/)
  assert.match(html, /max/)
  assert.match(html, /Zipply Pro/)
  assert.match(html, /Zipply Lite/)
  assert.match(html, /Zipply Ultra/)
  for (const level of ['off', 'low', 'high', 'max']) {
    assert.match(html, new RegExp(`>${level}<`))
  }
})

test('toChatConfig forwards selected model and reasoningEffort', () => {
  const { toChatConfig } = load('src/renderer/src/services/settingsService.ts')
  const config = toChatConfig({
    theme: 'obsidian',
    defaultModel: 'glm-5-3-flash-uncensored',
    reasoningEffort: 'max',
    systemPrompt: 'Test prompt',
    localOnly: true,
    accessMode: 'confirm'
  })
  assert.equal(config.model, 'glm-5-3-flash-uncensored')
  assert.equal(config.reasoningEffort, 'max')
})

test('toChatConfig omits reasoningEffort for models with empty reasoningLevels and uses per-model effort map', () => {
  const { toChatConfig, getModelReasoningEffort } = load('src/renderer/src/services/settingsService.ts')
  const baseSettings = {
    theme: 'obsidian',
    defaultModel: 'z-ai-glm-5-3',
    reasoningEffort: 'high',
    modelReasoningEfforts: {
      'gemini-4-neon': 'xhigh',
      'deepseek-v4-1-flash-1017-uncensored': 'low'
    },
    systemPrompt: 'Test prompt',
    localOnly: true,
    accessMode: 'confirm'
  }

  const fixedModelConfig = toChatConfig(baseSettings, 'z-ai-glm-5-3', '', {
    id: 'z-ai-glm-5-3',
    reasoningLevels: [],
    defaultReasoningEffort: null
  })
  assert.equal(fixedModelConfig.model, 'z-ai-glm-5-3')
  assert.equal(fixedModelConfig.reasoningEffort, undefined)

  const dynamicModelConfig = toChatConfig(baseSettings, 'gemini-4-neon', '', {
    id: 'gemini-4-neon',
    reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high'
  })
  assert.equal(dynamicModelConfig.reasoningEffort, 'xhigh')
  assert.equal(
    getModelReasoningEffort(baseSettings, {
      id: 'deepseek-v4-1-flash-1017-uncensored',
      reasoningLevels: ['off', 'low', 'high', 'max'],
      defaultReasoningEffort: 'high'
    }),
    'low'
  )
})

const SAMPLE_CATALOG = [
  {
    id: 'deepseek-v4-1-flash-1017-uncensored',
    displayName: 'Zipply Pro',
    shortName: 'Pro',
    description: 'Без цензуры (100%)',
    companyId: 'zipply',
    companyName: 'Zipply',
    censorship: 'uncensored',
    isAvailable: true,
    isDefault: true,
    reasoningLevels: ['off', 'low', 'high', 'max'],
    defaultReasoningEffort: 'high'
  },
  {
    id: 'glm-5-3-flash-uncensored',
    displayName: 'Zipply Lite',
    shortName: 'Lite',
    description: 'Цензура снята ~на 80%',
    companyId: 'zipply',
    companyName: 'Zipply',
    censorship: 'uncensored',
    isAvailable: true,
    isDefault: false,
    reasoningLevels: ['off', 'low', 'high', 'max'],
    defaultReasoningEffort: 'high'
  },
  {
    id: 'zipply-ultra',
    displayName: 'Zipply Ultra',
    shortName: 'Ultra',
    description: 'Скоро появится',
    companyId: 'zipply',
    companyName: 'Zipply',
    censorship: 'uncensored',
    isAvailable: false,
    isDefault: false,
    reasoningLevels: ['off', 'low', 'high', 'max'],
    defaultReasoningEffort: 'high'
  },
  {
    id: 'openai-gpt-62-astra',
    displayName: 'GPT-6.2 Astra',
    shortName: 'GPT-6.2 Astra',
    description: 'Флагман OpenAI',
    companyId: 'openai',
    companyName: 'OpenAI',
    censorship: 'censored',
    isAvailable: true,
    isDefault: false,
    reasoningLevels: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'high'
  },
  {
    id: 'claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5',
    shortName: 'Sonnet 5.5',
    description: 'Быстрый баланс Anthropic',
    companyId: 'anthropic',
    companyName: 'Anthropic',
    censorship: 'censored',
    isAvailable: true,
    isDefault: false,
    reasoningLevels: ['off', 'low', 'high', 'max'],
    defaultReasoningEffort: 'high'
  },
  {
    id: 'claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    shortName: 'Opus 5.5',
    description: 'Сложные задачи',
    companyId: 'anthropic',
    companyName: 'Anthropic',
    censorship: 'censored',
    isAvailable: true,
    isDefault: false,
    reasoningLevels: ['low', 'high', 'max'],
    defaultReasoningEffort: 'high'
  },
  {
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    shortName: 'Gemini 4 Neon',
    description: 'Google Gemini',
    companyId: 'google',
    companyName: 'Google',
    censorship: 'censored',
    isAvailable: true,
    isDefault: false,
    reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high'
  },
  {
    id: 'kimi-k3-1-pro',
    displayName: 'Kimi K3.1 Pro',
    shortName: 'Kimi K3.1 Pro',
    description: 'Moonshot AI',
    companyId: 'moonshot',
    companyName: 'Moonshot',
    censorship: 'censored',
    isAvailable: true,
    isDefault: false,
    reasoningLevels: ['off', 'low', 'high', 'max'],
    defaultReasoningEffort: 'max'
  },
  {
    id: 'z-ai-glm-5-3',
    displayName: 'GLM 5.3',
    shortName: 'GLM 5.3',
    description: 'Z.ai без выбора мощности',
    companyId: 'zai',
    companyName: 'Z.ai',
    censorship: 'censored',
    isAvailable: true,
    isDefault: false,
    reasoningLevels: [],
    defaultReasoningEffort: null
  }
]

test('ModeSelector Zipply view highlights Без цензуры, company icon, and switch button to censored models', () => {
  const { ModeSelector } = load('src/renderer/src/components/mode-selector/ModeSelector.tsx')
  const html = renderToStaticMarkup(React.createElement(ModeSelector, {
    model: 'deepseek-v4-1-flash-1017-uncensored',
    reasoningEffort: 'high',
    models: SAMPLE_CATALOG,
    catalogStatus: 'ready'
  }))
  assert.match(html, /Без цензуры/)
  assert.match(html, /Обычные модели/)
  assert.match(html, /с цензурой/i)
  assert.match(html, /data-company="zipply"/)
})

test('ModeSelector opens grouped list view when censored model is active, omits external descriptions, shows icons, and back button', () => {
  const { ModeSelector } = load('src/renderer/src/components/mode-selector/ModeSelector.tsx')
  const html = renderToStaticMarkup(React.createElement(ModeSelector, {
    model: 'claude-sonnet-5-5',
    reasoningEffort: 'high',
    models: SAMPLE_CATALOG,
    catalogStatus: 'ready'
  }))
  assert.match(html, /Sonnet 5\.5/)
  assert.match(html, /data-company="anthropic"/)
  assert.match(html, /data-icon-variant="anthropic"/)
  assert.match(html, /data-icon-variant="claude"/)
  assert.match(html, /С цензурой/)
  assert.match(html, /Zipply/)
  assert.match(html, /OpenAI/)
  assert.match(html, /Anthropic/)
  assert.match(html, /Google/)
  assert.match(html, /Moonshot/)
  assert.match(html, /Z\.ai/)
  assert.match(html, /GPT-6\.2 Astra/)
  assert.match(html, /Claude Sonnet 5\.5/)
  assert.match(html, /Claude Opus 5\.5/)
  assert.match(html, /Gemini 4 Neon/)
  assert.match(html, /Kimi K3\.1 Pro/)
  assert.match(html, /GLM 5\.3/)
  assert.doesNotMatch(html, /role="tablist"/)
  assert.doesNotMatch(html, /bg-surface-secondary/)
  assert.doesNotMatch(html, /Флагман OpenAI/)
  assert.doesNotMatch(html, /Баланс скорости и качества/)
})

test('ModeSelector adapts reasoning slider to custom levels and hides slider when reasoningLevels is empty', () => {
  const { ModeSelector } = load('src/renderer/src/components/mode-selector/ModeSelector.tsx')
  const neonHtml = renderToStaticMarkup(React.createElement(ModeSelector, {
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
    models: SAMPLE_CATALOG,
    catalogStatus: 'ready'
  }))
  assert.match(neonHtml, /Gemini 4 Neon/)
  for (const level of ['low', 'medium', 'high', 'xhigh']) {
    assert.match(neonHtml, new RegExp(`>${level}<`))
  }
  assert.doesNotMatch(neonHtml, />off</)

  const glmHtml = renderToStaticMarkup(React.createElement(ModeSelector, {
    model: 'z-ai-glm-5-3',
    reasoningEffort: 'high',
    models: SAMPLE_CATALOG,
    catalogStatus: 'ready'
  }))
  assert.match(glmHtml, /GLM 5\.3/)
  assert.match(glmHtml, /Не настраивается/)
  assert.doesNotMatch(glmHtml, /role="slider"/)
  assert.doesNotMatch(glmHtml, /GLM 5\.3 · high/)
})

test('ChatService sends reasoning_effort for OAuth authFetch requests', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  let capturedUrl = null
  let capturedBody = null
  const authFetch = async (url, init) => {
    capturedUrl = url
    capturedBody = JSON.parse(init.body)
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  const res = await ChatService.chat(
    {
      authFetch,
      model: 'deepseek-v4-1-flash-1017-uncensored',
      reasoningEffort: 'max',
      stream: false
    },
    [{ role: 'user', content: 'hi' }]
  )
  assert.equal(res.content, 'ok')
  assert.equal(capturedUrl, '/api/code/chat/completions')
  assert.equal(capturedBody.model, 'deepseek-v4-1-flash-1017-uncensored')
  assert.equal(capturedBody.reasoning_effort, 'max')
})
