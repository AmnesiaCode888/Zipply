/** Presentation metadata must not change execution identity. */
export function executionArgumentKey(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw
    const { activity: _activity, ...args } = parsed as Record<string, unknown>
    return JSON.stringify(args)
  } catch { return raw }
}

// For no-progress detection only. Do not reorder actual arguments or alter cache keys.
export function progressArgumentKey(raw: string): string {
  const key = executionArgumentKey(raw)
  try {
    const args = JSON.parse(key)
    if (!args || typeof args !== 'object' || Array.isArray(args)) return key
    return JSON.stringify(Object.keys(args).sort().map(k => [k, args[k]]))
  } catch { return key }
}
