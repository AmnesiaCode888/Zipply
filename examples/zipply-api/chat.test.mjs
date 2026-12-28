import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ask } from './chat.mjs'

test('sends one chat request to Zipply and extracts its reply', async () => {
  const send = async (url, opts) => {
    assert.equal(url, 'https://zipply.my/v1/chat/completions')
    assert.equal(opts.headers.Authorization, 'Bearer example')
    assert.deepEqual(JSON.parse(opts.body), {model: 'glm-5.3', messages: [{role:'user', content:'Hello'}]})
    return Response.json({choices: [{message: {content:'OK'}}]})
  }
  assert.equal(await ask('Hello', {key:'example', model:'glm-5.3', send}), 'OK')
})

test('fails without a key and reports HTTP errors without echoing private data', async () => {
  await assert.rejects(ask('Hello', {key:''}), /ZIPPLY_API_KEY/)
  await assert.rejects(ask('Hello', {key:'example', send:async()=>new Response('private', {status:401})}), {message:'Zipply API HTTP 401'})
})
