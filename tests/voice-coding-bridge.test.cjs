const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const out = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file)
  m.paths = module.paths
  m._compile(out.outputFiles[0].text, m.filename)
  return m.exports
}

test('VoiceFastClassifier classifies coding_agents status, dispatch, steer, stop, and open_chat cleanly', async () => {
  const { VoiceFastClassifier } = load('src/main/services/voice/VoiceFastClassifier.ts')
  const cfg = { router: 'openrouter', apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', fastModel: 'f' }

  const llmClassifier = new VoiceFastClassifier({
    classifyFn: async (_cfg, messages) => {
      const prompt = messages[messages.length - 1].content
      if (prompt.includes('отправь агенту')) {
        return {
          content: JSON.stringify({
            toolkit: 'coding_agents',
            codingAction: { op: 'dispatch', targetQuery: 'Zipply', prompt: 'почини тесты в трее', newChat: true },
            confidence: 0.96
          })
        }
      }
      return {
        content: JSON.stringify({
          toolkit: 'coding_agents',
          codingAction: { op: 'status' },
          confidence: 0.97
        })
      }
    }
  })

  const statusRes = await llmClassifier.classify({ transcript: 'Что сейчас делают кодинг-агенты?', config: cfg })
  assert.equal(statusRes.toolkit, 'coding_agents')
  assert.equal(statusRes.codingAction?.op, 'status')

  const dispatchRes = await llmClassifier.classify({
    transcript: 'Джарвис, отправь агенту в проект Zipply задачу: почини тесты в трее',
    config: cfg
  })
  assert.equal(dispatchRes.toolkit, 'coding_agents')
  assert.equal(dispatchRes.codingAction?.op, 'dispatch')
  assert.equal(dispatchRes.codingAction?.targetQuery, 'Zipply')
  assert.equal(dispatchRes.codingAction?.prompt, 'почини тесты в трее')
  assert.equal(dispatchRes.codingAction?.newChat, true)

  // Offline heuristic fallback also recognizes coding_agents commands
  const fallbackClassifier = new VoiceFastClassifier({
    classifyFn: async () => {
      throw new Error('offline')
    }
  })
  const stopRes = await fallbackClassifier.classify({ transcript: 'Останови кодинг-агента', config: cfg })
  assert.equal(stopRes.toolkit, 'coding_agents')
  assert.equal(stopRes.codingAction?.op, 'stop')

  const openRes = await fallbackClassifier.classify({ transcript: 'Открой чат с подтверждением', config: cfg })
  assert.equal(openRes.toolkit, 'coding_agents')
  assert.equal(openRes.codingAction?.op, 'open_chat')
})

test('VoiceCodingBridge and VoiceTurnOrchestrator handle status queries and task dispatches end-to-end', async () => {
  const { VoiceCodingBridge } = load('src/main/services/voice/VoiceCodingBridge.ts')
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')
  const { VoiceAgent } = load('src/main/services/voice/VoiceAgent.ts')

  const dispatchedCommands = []
  const snapshot = {
    voice: {
      status: 'listening',
      micMuted: false,
      speakerMuted: false,
      backgroundEnabled: true,
      wakePhrase: 'Jarvis'
    },
    agents: [
      {
        sessionId: 'chat-1',
        title: 'Сборка трея',
        folderPath: 'C:/repo/Zipply',
        status: 'waiting_approval',
        statusLabel: 'Ждёт подтверждения',
        detail: 'npm test',
        updatedAt: 100
      },
      {
        sessionId: 'chat-2',
        title: 'Рефактор API',
        status: 'working',
        statusLabel: 'Редактирует файл',
        updatedAt: 90
      }
    ],
    projects: [{ name: 'Zipply', folderPath: 'C:/repo/Zipply' }],
    activeSessionId: 'chat-1'
  }

  const bridge = new VoiceCodingBridge({
    getSnapshot: () => snapshot,
    dispatchCommand: async (cmd) => {
      dispatchedCommands.push(cmd)
      return {
        correlationId: 'c1',
        ok: true,
        op: cmd.op,
        sessionId: 'chat-3',
        chatTitle: 'Новый фикс',
        message: 'Задача запущена'
      }
    }
  })

  const seenAgentInputs = []
  const agent = new VoiceAgent({
    chatFn: async (_cfg, messages, _tools, onChunk) => {
      seenAgentInputs.push(messages[messages.length - 1].content)
      onChunk('Один агент ждёт подтверждения в чате Сборка трея, второй редактирует файл.')
      return {
        content: 'Один агент ждёт подтверждения в чате Сборка трея, второй редактирует файл.',
        tool_calls: []
      }
    }
  })

  const fastClassifier = {
    classify: async ({ transcript }) => {
      if (transcript.includes('делают')) {
        return { toolkit: 'coding_agents', codingAction: { op: 'status' }, confidence: 0.98 }
      }
      return {
        toolkit: 'coding_agents',
        codingAction: { op: 'dispatch', targetQuery: 'Zipply', prompt: 'проверь сборку' },
        confidence: 0.96
      }
    }
  }

  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => ({
      router: 'openrouter',
      apiKey: 'k',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'm',
      fastModel: 'f'
    }),
    fastToolkits: true,
    fastClassifier,
    voiceAgent: agent,
    codingBridge: bridge
  })

  // 1. Status query feeds live agent snapshot into VoiceAgent
  const statusEvents = []
  await orchestrator.startTurn(
    's-status',
    { turnId: 't-status', transcript: 'Что делают кодинг-агенты?', speakResponse: false },
    { onTurnEvent: (e) => statusEvents.push(e), onTtsChunk: () => {} }
  )
  assert.equal(
    statusEvents.some((e) => e.type === 'toolkit' && e.toolkit.kind === 'coding_agents' && e.toolkit.state === 'done'),
    true
  )
  assert.ok(seenAgentInputs[0].includes('Сборка трея'))
  assert.ok(seenAgentInputs[0].includes('ЖДЁТ ПОДТВЕРЖДЕНИЯ'))
  assert.ok(seenAgentInputs[0].includes('Рефактор API'))

  // 2. Dispatch sends command via bridge and replies directly without extra LLM turn
  const dispatchEvents = []
  await orchestrator.startTurn(
    's-dispatch',
    {
      turnId: 't-dispatch',
      transcript: 'Отправь агенту в Zipply задачу проверь сборку',
      workspacePath: 'C:/repo/Zipply',
      sessionId: 'chat-1',
      speakResponse: false
    },
    { onTurnEvent: (e) => dispatchEvents.push(e), onTtsChunk: () => {} }
  )
  assert.equal(dispatchedCommands.length, 1)
  assert.equal(dispatchedCommands[0].op, 'dispatch')
  assert.equal(dispatchedCommands[0].prompt, 'проверь сборку')
  assert.equal(
    dispatchEvents.some((e) => e.type === 'action' && e.ok === true && e.title.includes('Новый фикс')),
    true
  )
  assert.equal(seenAgentInputs.length, 1)
})
