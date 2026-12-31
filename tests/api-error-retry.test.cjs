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
  assert.match(displayFromRawHtml, /временно недоступен/)

  const displayStandaloneHtml = formatDisplayErrorMessage(CLOUDFLARE_502_HTML)
  assert.equal(displayStandaloneHtml.includes('<!DOCTYPE'), false)
})

test('ChatService.chat retries transient 502/503/504 errors and succeeds', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  let attempts = 0
  const statuses = [502, 503, 504]

  const res = await ChatService.chat(
    {
      model: 'external-retry-fixture',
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
        model: 'external-retry-fixture',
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

test('a provider error in successful JSON or SSE is never accepted as a completed turn', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const upstream = { error: { code: 503, message: 'Upstream overloaded' } }
  const broken = [
    () => Response.json(upstream),
    () => new Response('data:{"choices":[{"delta":{"reasoning":"wait"}}]}\n\ndata:{"choices":[{"finish_reason":"error"}]}\n\ndata: [DONE]\n\n'),
    () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: invalid\n\ndata: [DONE]\n\n'),
    () => new Response('data: [DONE]\n\n')
  ]
  const retries = []
  let draft = ''
  let attempts = 0
  const result = await ChatService.chat({
    model: 'test', retryBaseDelayMs: 0,
    requestTransport: async () => broken[attempts++]?.() ?? Response.json({ choices: [{ message: { content: 'ok' } }] })
  }, [], undefined, chunk => { draft += chunk }, chunk => { draft += chunk }, undefined, undefined,
  ({ attempt }) => { retries.push(attempt); draft = '' })
  assert.equal(result.content, 'ok')
  assert.equal(draft, 'ok')
  assert.deepEqual(retries, [2, 3, 4, 5])
  let calls = 0
  await assert.rejects(ChatService.chat({
    model: 'test', stream: false, retryBaseDelayMs: 0,
    requestTransport: async () => {
      calls++
      return Response.json({ error: { code: 401, message: 'invalid credentials' } })
    }
  }, []), /invalid credentials/)
  assert.equal(calls, 1)
})

test('user-facing turns recover from upstream disconnects and reasoning-only output', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  let attempts = 0
  const result = await ChatService.chat({
    model: 'test', retryBaseDelayMs: 0, requireVisibleOutput: true,
    requestTransport: async () => {
      if (++attempts === 1) return new Response('upstream disconnected', { status: 499 })
      if (attempts === 2) return new Response('data: {"choices":[{"delta":{"reasoning":"wait"},"finish_reason":"stop"}]}\n\n')
      return Response.json({ choices: [{ message: { content: 'ok' } }] })
    }
  }, [])
  assert.equal(result.content, 'ok')
  assert.equal(attempts, 3)
})

test('Responses and Anthropic retry interrupted streams, including embedded errors after a delta', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  for (const [apiMode, delta, error, done] of [
    ['responses', text => ({ type: 'response.output_text.delta', delta: text }),
      { type: 'response.failed', response: { error: { message: 'upstream failed' } } }, { type: 'response.completed' }],
    ['anthropic_messages', text => ({ type: 'content_block_start', index: 0, content_block: { type: 'text', text } }),
      { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } }, { type: 'message_stop' }]
  ]) {
    let attempts = 0
    const result = await ChatService.chat({
      model: 'test', apiMode, retryBaseDelayMs: 0,
      requestTransport: async () => {
        attempts++
        const events = attempts === 1 ? [delta('a')] : attempts === 2 ? [delta('b'), error] : [delta('ok'), done]
        return new Response(events.map(item => 'data:' + JSON.stringify(item) + '\n\n').join(''))
      }
    }, [])
    assert.equal(result.content, 'ok')
    assert.equal(attempts, 3)
  }
})

test('cancellation interrupts router backoff without another request', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(ChatService.chat({
    model: 'test', requestTransport: async () => {
      calls++
      return new Response('overloaded', { status: 429, headers: { 'Retry-After': '45' } })
    }
  }, [], undefined, undefined, undefined, undefined, controller.signal, retry => {
    assert.ok(retry.delayMs >= 45000)
    setImmediate(() => controller.abort())
  }), /Cancelled by user/)
  assert.equal(calls, 1)
})

test('chat maps provider errors to actionable messages without leaking response bodies', () => {
  const {formatDisplayErrorMessage: show} = load('src/shared/apiError.ts')
  assert.equal(show('API error HTTP 402: insufficient balance'), 'Недостаточно средств на балансе.')
  assert.equal(show('API error HTTP 402: context budget exceeded'), 'Недостаточно средств на балансе.')
  assert.match(show('API error HTTP 400: context_length_exceeded'), /новый чат/)
  assert.match(show('fetch failed'), /интернет/)
  assert.equal(show('Проверка статуса остановлена. Повторный запрос не отправлен.'), 'Не удалось восстановить соединение.')
  assert.equal(show('Не удалось выполнить резюмирование контекста. История сохранена. Причина: Не удалось восстановить соединение.'), 'Не удалось восстановить соединение.')
  assert.equal(show('Поток ответа модели оборвался до завершения. Частичный текст сохранён; вызовы инструментов не выполнялись.'), 'Ответ прервался.')
  assert.equal(show('Достигнут лимит длины ответа. Нажмите «Продолжить», чтобы закончить задачу по частям.'), 'Ответ не поместился целиком.')
  assert.equal(show('Ответ модели не получен. Резерв снят. Списание с кошелька за этот запрос — 0 $.'),
    'Ответ прервался.')
  assert.equal(show('API error HTTP 409: request_released'), 'Ответ прервался.')
  assert.equal(show('API error HTTP 409: request_confirmed'), 'Ответ недоступен.')
  assert.equal(show('Модель временно недоступна с изображениями. Запрос не отправлен, списаний нет.'), 'Модель временно недоступна с изображениями.')
  for(const status of [400,401,402,403,404,408,409,413,418,422,429,500,502,503,504,524])
    assert.doesNotMatch(show('API error HTTP '+status+': private content'), /HTTP|private/)
  const {resolveModelBrand} = load('src/shared/models.ts')
  assert.equal(resolveModelBrand('qwen4-35b'), 'qwen')
})

test('funding errors stop immediately and transient 429 retries only once', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const { zipplyFundingFailure } = load('src/shared/apiError.ts')
  for (const [status, code, count, reason] of [
    [402, 'insufficient_balance', 1, 'wallet'],
    [402, 'context_budget_exceeded', 1, 'wallet'],
    [429, 'quota_exhausted', 1, 'subscription'],
    [429, 'rate_limit_exceeded', 2, undefined]
  ]) {
    let calls = 0
    await assert.rejects(ChatService.chat({
      model: 'test', retryBaseDelayMs: 0,
      requestTransport: async () => {
        calls++
        return Response.json({ error: { code, message: code.replaceAll('_', ' ') } }, { status, headers: { 'Retry-After': '0' } })
      }
    }, [{role: 'user', content: 'hello'}]), err => {
      assert.equal(zipplyFundingFailure(err.message), reason, err.message)
      return true
    })
    assert.equal(calls, count)
  }
})

test('minute limit waits for the full window and can be stopped', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(ChatService.chat({
    model: 'test', retryBaseDelayMs: 0, requestTransport: async () => {
      calls++
      return Response.json({ error: { code: 'rate_limit_exceeded' } }, { status: 429 })
    }
  }, [], undefined, undefined, undefined, undefined, controller.signal, retry => {
    assert.equal(retry.delayMs, 60000)
    assert.equal(retry.rateLimited, true)
    assert.equal(retry.maxAttempts, 2)
    controller.abort()
  }), /Cancelled by user/)
  assert.equal(calls, 1)
})

test('Desktop keeps limit details out of chat', () => {
  const { formatHttpApiError, formatDisplayErrorMessage } = load('src/shared/apiError.ts')
  for (const reason of ['key_tpm','plan_tpm','key_rpm','shared_ip','plan_parallel']) {
    const message = formatDisplayErrorMessage(formatHttpApiError(429, JSON.stringify({error:{reason, retryAfter: 17}})))
    assert.equal(message, 'Слишком много запросов. Попробуйте чуть позже.')
  }
})
