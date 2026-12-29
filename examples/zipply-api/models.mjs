import { pathToFileURL } from 'node:url'

export function listModels(catalog) {
  if (!Array.isArray(catalog?.models)) throw new Error('Invalid Zipply model catalog.')
  return catalog.models.filter(m =>
    typeof m?.id === 'string' && m.id.trim() &&
    Array.isArray(m.tags) && m.tags.includes('uncensored') &&
    Array.isArray(m.endpoints) && m.endpoints.includes('chat/completions')
  ).map(m => ({
    id: m.id,
    builder: 'https://zipply.my/tools/uncensored-api?' + new URLSearchParams({ model: m.id })
  }))
}

export async function discover(send = fetch) {
  const response = await send('https://zipply.my/models', { signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw new Error('Zipply catalog HTTP ' + response.status)
  return listModels(await response.json())
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await discover(), null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
