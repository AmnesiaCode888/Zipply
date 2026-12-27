/** Serialize the latest feed only after IPC acknowledges the previous write. */
export function createFeedSaves<T>(
  save: (item: T) => Promise<void>,
  failed: (item: T, error: unknown) => void,
  settled: (item: T) => void
) {
  const saving = new Set<T>()
  const dirty = new Set<T>()
  const run = async (item: T): Promise<void> => {
    saving.add(item)
    try {
      do {
        dirty.delete(item)
        try { await save(item) }
        catch (error) { failed(item, error) }
      } while (dirty.has(item))
    } finally {
      saving.delete(item)
      settled(item)
    }
  }

  return {
    request(item: T) {
      if (saving.has(item)) dirty.add(item)
      else void run(item)
    },
    cancelPending(item: T) { return dirty.delete(item) },
    busy(item: T) { return saving.has(item) },
    // The main process serializes writes per chat and flushes before quitting.
    // Send a final pending snapshot immediately while the IPC bridge still exists.
    flush() {
      for (const item of dirty) {
        dirty.delete(item)
        void save(item).catch(error => failed(item, error))
      }
    }
  }
}
