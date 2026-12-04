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

test('AgentRunner drainSteers supports multimodal steer payloads with images and files', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const { saveAttachment } = load('src/main/services/DocumentUploads.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-steer-'))
  try {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
    const imgAtt = await saveAttachment(dir, 'ui.png', png)
    const sentBodies = []
    let turn = 0
    const transport = async (_url, init) => {
      const body = JSON.parse(init.body)
      sentBodies.push(body)
      turn++
      const text = turn === 1 ? '' : 'Got the image.'
      const toolCalls = turn === 1
        ? [{ id: 'tc1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }]
        : undefined
      return new Response(JSON.stringify({
        choices: [{ finish_reason: toolCalls ? 'tool_calls' : 'stop', message: { role: 'assistant', content: text, tool_calls: toolCalls } }]
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    let steered = false
    const events = []
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Start' }],
      {
        workspacePath: dir,
        model: 'gpt-4.1',
        apiKey: 'test',
        stream: false,
        accessMode: 'automatic',
        requestTransport: transport,
        consumeSteers: () => {
          if (steered) return []
          steered = true
          return [{
            text: 'Look at [ui.png]',
            contentParts: [
              { type: 'text', text: 'Look at [Вложение-фото: "ui.png" (#1)]' },
              { type: 'image_url', image_url: { url: `zipply-upload:${imgAtt.path}` } }
            ]
          }]
        }
      },
      evt => events.push(evt)
    )

    assert.equal(sentBodies.length >= 2, true)
    const secondReqMessages = sentBodies[1].messages
    const hasResolvedImg = secondReqMessages.some(m =>
      m.role === 'user' && Array.isArray(m.content) && m.content.some(p => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,'))
    )
    assert.equal(hasResolvedImg, true)
    assert.equal(events.some(e => e.type === 'steer_applied'), true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
