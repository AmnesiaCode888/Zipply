/** Only cached URLs and live consumers keep previews alive. Owners must never
 * be referenced by their finalizer or a detached feed could stay alive forever. */
export class PreviewCache extends Map<string, string> {
  private readonly owners = new WeakMap<object, Set<string>>()
  private readonly references = new Map<string, number>()
  private readonly released = new FinalizationRegistry<Set<string>>(urls => {
    for (const url of urls) {
      const remaining = (this.references.get(url) ?? 1) - 1
      if (remaining > 0) this.references.set(url, remaining)
      else {
        this.references.delete(url)
        this.releaseUnused(url)
      }
    }
  })

  constructor(private readonly capacity = 24) { super() }

  pin(owner: object, url: string): string {
    if (!url.startsWith('blob:')) return url
    let urls = this.owners.get(owner)
    if (!urls) {
      urls = new Set()
      this.owners.set(owner, urls)
      this.released.register(owner, urls)
    }
    if (!urls.has(url)) {
      urls.add(url)
      this.references.set(url, (this.references.get(url) ?? 0) + 1)
    }
    return url
  }

  private releaseUnused(url: string): void {
    if (url.startsWith('blob:') && !this.references.has(url) && !Array.from(this.values()).includes(url)) {
      URL.revokeObjectURL(url)
    }
  }

  override get(key: string): string | undefined {
    const url = super.get(key)
    if (url) this.set(key, url)
    return url
  }

  override set(key: string, url: string): this {
    const previous = super.get(key)
    super.delete(key)
    super.set(key, url)
    if (previous && previous !== url) this.releaseUnused(previous)
    if (this.size > this.capacity) this.delete(this.keys().next().value!)
    return this
  }

  override delete(key: string): boolean {
    const previous = super.get(key)
    if (!super.delete(key)) return false
    if (previous) this.releaseUnused(previous)
    return true
  }

  override clear(): void {
    for (const key of this.keys()) this.delete(key)
  }
}

/** Limit simultaneous IPC buffers, including across different chat feeds. */
export class PreviewReader {
  private readonly pending = new Map<string, Promise<string | undefined>>()
  private readonly waiting: (() => void)[] = []
  private available = 3

  read(key: string, read: () => Promise<string | undefined>): Promise<string | undefined> {
    const pending = this.pending.get(key)
    if (pending) return pending
    const task = this.run(read).finally(() => this.pending.delete(key))
    this.pending.set(key, task)
    return task
  }

  private async run(read: () => Promise<string | undefined>): Promise<string | undefined> {
    if (this.available) this.available--
    else await new Promise<void>(resolve => this.waiting.push(resolve))
    try {
      return await read()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.available++
    }
  }
}
