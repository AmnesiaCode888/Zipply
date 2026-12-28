import { pathToFileURL } from 'node:url'

export async function ask(prompt, { key = process.env.ZIPPLY_API_KEY, model = process.env.ZIPPLY_MODEL || 'glm-5.3-flash', send = fetch } = {}) {
  if (!key) throw new Error('Set ZIPPLY_API_KEY in your environment.')
  const response = await send('https://zipply.my/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(90000)
  })
  if (!response.ok) throw new Error('Zipply API HTTP ' + response.status)
  const text = (await response.json()).choices?.[0]?.message?.content
  if (!text) throw new Error('No text returned. Check the model and response format.')
  return text
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await ask(process.argv.slice(2).join(' ') || 'Write a JavaScript test for an empty name.'))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
