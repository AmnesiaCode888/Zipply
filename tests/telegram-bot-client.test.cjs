const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const code = buildSync({
    entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
  }).outputFiles[0].text
  const filename = path.resolve(file)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(code, filename)
  return mod.exports
}

test('TelegramBotClient sends sendMessageDraft with can_stop and falls back on icon_custom_emoji_id error', async () => {
  const { TelegramBotClient } = load('src/main/services/telegram/TelegramBotClient.ts')
  const calls = []
  const mockFetch = async (url, init) => {
    const method = url.split('/').pop()
    const body = init?.body ? JSON.parse(init.body) : {}
    calls.push({ method, body })

    if (method === 'sendMessage' && JSON.stringify(body).includes('icon_custom_emoji_id')) {
      return {
        ok: false,
        status: 400,
        json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: BUTTON_CUSTOM_EMOJI_INVALID' })
      }
    }

    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 101 } })
    }
  }

  const client = new TelegramBotClient('TOKEN', mockFetch)
  await client.sendMessageDraft({
    chat_id: 42,
    draft_id: 777,
    text: 'Думаю...',
    parse_mode: 'HTML',
    can_stop: true,
    keep_on_stop: true
  })

  assert.equal(calls[0].method, 'sendMessageDraft')
  assert.equal(calls[0].body.can_stop, true)
  assert.equal(calls[0].body.keep_on_stop, true)
  assert.equal(calls[0].body.draft_id, 777)

  const msg = await client.sendMessage({
    chat_id: 42,
    text: 'Подтвердить?',
    reply_markup: {
      inline_keyboard: [[{
        text: 'Разрешить',
        callback_data: 'ok',
        style: 'success',
        icon_custom_emoji_id: '5432109876543210987'
      }]]
    }
  })

  assert.equal(msg.message_id, 101)
  // First attempt had icon_custom_emoji_id, retry stripped icon_custom_emoji_id while keeping style
  assert.equal(calls.length, 3)
  assert.equal(calls[2].body.reply_markup.inline_keyboard[0][0].style, 'success')
  assert.equal(calls[2].body.reply_markup.inline_keyboard[0][0].icon_custom_emoji_id, undefined)
})
