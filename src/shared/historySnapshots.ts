/** Replace an internal compaction marker with the history it represents. */
export function resolveHistorySnapshots<T extends { name?: string; content: unknown; role: string }>(history: readonly T[]): T[] {
  let result = [...history]
  // Old sessions can contain nested markers from earlier runs.
  for (let depth = 0; depth < 32; depth++) {
    const index = result.findLastIndex(message => message.name === 'zipply_context_snapshot')
    if (index < 0 || typeof result[index].content !== 'string') break
    try {
      const snapshot: unknown = JSON.parse(result[index].content as string)
      if (!Array.isArray(snapshot) || !snapshot.every(message => message && typeof message === 'object'
        && ['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role)
        && ('content' in message))) break
      result = [...snapshot as T[], ...result.slice(index + 1)]
    } catch { break }
  }
  return result
}
