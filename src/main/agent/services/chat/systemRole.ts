/**
 * Select `developer` only for OpenAI reasoning/frontier models that treat it as the
 * application-instruction channel; all other models/providers use `system`.
 */
export function resolveSystemRole(model?: string, _baseUrl?: string): 'system' | 'developer' {
  const raw = (model || '').trim().toLowerCase().replace(/^models\//, '')
  if (!raw) return 'system'

  const slashIdx = raw.indexOf('/')
  const modelId = slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw
  if (slashIdx >= 0) {
    const provider = raw.slice(0, slashIdx)
    if (provider !== 'openai') return 'system'
  }

  return /^(?:o1(?!-(?:mini|preview))|o3|o4|gpt-5|codex)(?:$|[-._])/.test(modelId)
    ? 'developer'
    : 'system'
}
