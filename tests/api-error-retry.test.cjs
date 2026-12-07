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

const CLOUDFLARE_502_HTML = `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<!--[if IE 7]>    <html class="no-js ie7 oldie" lang="en-US"> <![endif]-->
<html><head><title>Bad gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>`

test('apiError formats HTML 502/503/504 and JSON errors cleanly', () => {
  const {
    isHtmlPayload,
    formatHttpApiError,
    formatDisplayErrorMessage
  } = load('src/shared/apiError.ts')

  assert.equal(isHtmlPayload(CLOUDFLARE_502_HTML), true)
  assert.equal(isHtmlPayload('Plain text error'), false)

  const formatted502 = formatHttpApiError(502, CLOUDFLARE_502_HTML)
  assert.match(formatted502, /^API error HTTP 502:/)
  assert.equal(formatted502.includes('<!DOCTYPE'), false)
  assert.equal(formatted502.includes('<html'), false)
  assert.match(formatted502, /Bad Gateway/i)

  const formattedJson = formatHttpApiError(500, JSON.stringify({ error: { message: 'Upstream crashed' } }))
  assert.equal(formattedJson, 'API error HTTP 500: Upstream crashed')

  const displayFromRawHtml = formatDisplayErrorMessage(`API error HTTP 502: ${CLOUDFLARE_502_HTML}`)
  assert.equal(displayFromRawHtml.includes('<!DOCTYPE'), false)
  assert.match(displayFromRawHtml, /HTTP 502/)

  const displayStandaloneHtml = formatDisplayErrorMessage(CLOUDFLARE_502_HTML)
  assert.equal(displayStandaloneHtml.includes('<!DOCTYPE'), false)
})

test('ChatService.chat retries transient 502/503/504 errors and succeeds', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  let attempts = 0
  const statuses = [502, 503, 504]

  const res = await ChatService.chat(
    {
      model: 'zipply-1-lite',
      stream: false,
      retryBaseDelayMs: 0,
      requestTransport: async () => {
        attempts++
        const status = statuses[attempts - 1]
        if (status) {
          return new Response(CLOUDFLARE_502_HTML, {
            status,
            headers: { 'content-type': 'text/html' }
          })
        }
        return Response.json({
          choices: [{ message: { content: 'Recovered after 5xx' }, finish_reason: 'stop' }]
        })
      }
    },
    [{ role: 'user', content: 'hello' }]
  )

  assert.equal(attempts, 4)
  assert.equal(res.content, 'Recovered after 5xx')
})

test('ChatService.chat exhausts 5 attempts on persistent 502 HTML without leaking raw HTML', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  let attempts = 0

  await assert.rejects(
    ChatService.chat(
      {
        model: 'zipply-1-lite',
        stream: false,
        retryBaseDelayMs: 0,
        requestTransport: async () => {
          attempts++
          return new Response(CLOUDFLARE_502_HTML, { status: 502 })
        }
      },
      [{ role: 'user', content: 'hello' }]
    ),
    (err) => {
      assert.match(err.message, /^API error HTTP 502:/)
      assert.equal(err.message.includes('<!DOCTYPE'), false)
      assert.equal(err.message.includes('<!--[if'), false)
      return true
    }
  )

  assert.equal(attempts, 5)
})

test('ChatService.embed retries transient 502 errors', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  let attempts = 0

  const vectors = await ChatService.embed(
    {
      embeddingModel: 'text-embedding-3-small',
      retryBaseDelayMs: 0,
      requestTransport: async () => {
        attempts++
        if (attempts < 3) {
          return new Response(CLOUDFLARE_502_HTML, { status: 502 })
        }
        return Response.json({ data: [{ embedding: [0.1, 0.2, 0.3] }] })
      }
    },
    'test input'
  )

  assert.equal(attempts, 3)
  assert.deepEqual(vectors, [[0.1, 0.2, 0.3]])
})
