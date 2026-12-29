import test from 'node:test'
import assert from 'node:assert/strict'
import { discover, listModels } from './models.mjs'

const model = {id:'model/a+b&c', tags:['coding','uncensored'], endpoints:['chat/completions']}
test('public lookup without authorization, preserving the model ID', async () => {
  const rows = await discover(async (url, options) => {
    assert.equal(url, 'https://zipply.my/models')
    assert.deepEqual(Object.keys(options), ['signal'])
    return Response.json({models:[model]})
  })
  assert.equal(rows.length, 1)
  assert.equal(new URL(rows[0].builder).searchParams.get('model'), model.id)
})
test('requires both an exact tag and chat support', () => {
  assert.deepEqual(listModels({models:[null, {}, {...model,tags:['not-uncensored']},
    {...model,endpoints:['responses']}, {...model,id:''}, {...model,tags:'uncensored'}]}), [])
})
test('distinguishes empty results from errors', async () => {
  assert.deepEqual(listModels({models:[]}), [])
  assert.throws(() => listModels({}), /Invalid/)
  await assert.rejects(discover(async () => new Response(null,{status:503})), /503/)
})
