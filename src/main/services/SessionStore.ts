import * as fs from 'fs/promises'
import * as path from 'path'
import { CHAT_STORAGE_KEY, type PersistedChatSession } from '../../shared/chatSession'
import { normalizeChatSession } from '../../shared/chatValidation'
import { writeFileAtomic } from './pathUtils'
import { sessionFilePath } from './SessionPaths'

type MigrationSource = 'application' | 'desktop' | 'development'
interface DeletedSession { id: string; deleted: true }
interface SessionLoadResult { sessions: PersistedChatSession[]; errors: string[] }

export class SessionStore {
  private pending = new Map<string, Promise<void>>()
  private initialization: Promise<void> = Promise.resolve()
  private queued = new Map<string, { snapshot: PersistedChatSession; done: Promise<void> }>()

  constructor(private userData: string) {}

  initialize(origin: Exclude<MigrationSource, 'application'>, legacy?: string | null): Promise<SessionLoadResult> {
    const current = this.initialization.then(async () => {
      const errors: string[] = []
      for (const source of ['application', origin] as const) {
        try {
          await this.migrate(source, legacy)
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error))
        }
      }
      const result = await this.loadAll()
      return { sessions: result.sessions, errors: [...errors, ...result.errors] }
    })
    // Only keep the barrier. Its caller owns the (potentially large) history.
    this.initialization = current.then(() => undefined, () => undefined)
    return current
  }

  private async loadAll(): Promise<SessionLoadResult> {
    const dir = path.join(this.userData, 'sessions')
    const sessions: PersistedChatSession[] = []
    const errors: string[] = []
    let entries: string[]
    try {
      entries = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push('Не удалось прочитать список чатов.')
      return { sessions, errors }
    }
    for (const entry of entries) {
      const id = entry.slice(0, -5)
      if (!entry.endsWith('.json') || !/^[a-zA-Z0-9_-]+$/.test(id)) continue
      try {
        const record = await this.read(id)
        if (record && !('deleted' in record)) sessions.push(record)
      } catch {
        errors.push(`Не удалось прочитать чат ${id}.`)
      }
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    return { sessions, errors }
  }

  private async read(id: string): Promise<PersistedChatSession | DeletedSession | undefined> {
    const raw = await this.readOptional(sessionFilePath(this.userData, id))
    if (raw === null) return
    const record = JSON.parse(raw)
    if (record?.id !== id) throw new Error('Некорректный идентификатор сохранённого чата.')
    if (record.deleted === true) return { id, deleted: true }
    const session = normalizeChatSession(record)
    if (!session) throw new Error('Некорректный формат сохранённого чата.')
    return session
  }

  private async readOptional(file: string): Promise<string | null> {
    try { return await fs.readFile(file, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  private async migrate(source: MigrationSource, legacy?: string | null): Promise<void> {
    if (source !== 'application' && legacy === undefined) return
    const marker = path.join(this.userData, 'storage', `chat-sessions-v2-${source}.done`)
    if (await this.readOptional(marker) !== null) return
    const snapshot = source === 'application'
      ? await this.readOptional(path.join(this.userData, 'storage', `${CHAT_STORAGE_KEY}.json`))
      : null
    const input = source === 'application' ? (snapshot === null ? null : JSON.parse(snapshot).value) : legacy
    if (input !== null) {
      if (typeof input !== 'string') throw new Error('Некорректный формат прежней истории чатов.')
      const records: unknown = JSON.parse(input)
      if (!Array.isArray(records)) throw new Error('Некорректный формат прежней истории чатов.')
      let skipped = 0
      for (const value of records) {
        const session = normalizeChatSession(value)
        if (!session) {
          skipped++
          continue
        }
        await this.enqueue(session.id, async () => {
          let existing: Awaited<ReturnType<SessionStore['read']>>
          try {
            existing = await this.read(session.id)
          } catch (error) {
            // Preserve an unreadable current file for inspection instead of replacing it from an older snapshot.
            skipped++
            return
          }
          if (!existing || (!('deleted' in existing) && session.updatedAt > existing.updatedAt)) {
            await this.write(session)
          }
        })
      }
      if (skipped) throw new Error(`Не удалось перенести записи чатов: ${skipped}.`)
    }
    await writeFileAtomic(marker, 'done\n', 0o600)
  }

  private write(session: PersistedChatSession | DeletedSession): Promise<string> {
    return writeFileAtomic(sessionFilePath(this.userData, session.id), JSON.stringify(session), 0o600)
  }

  private enqueue(id: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.pending.get(id) || Promise.resolve()
    const current = previous.catch(() => {}).then(operation)
    this.pending.set(id, current)
    void current.finally(() => { if (this.pending.get(id) === current) this.pending.delete(id) }).catch(() => {})
    return current
  }

  save(session: PersistedChatSession): Promise<void> {
    const queued = this.queued.get(session.id)
    if (queued) {
      queued.snapshot = session
      return queued.done
    }
    const slot = { snapshot: session, done: Promise.resolve() }
    this.queued.set(session.id, slot)
    slot.done = this.scheduleSave(session.id, slot)
    return slot.done
  }

  private scheduleSave(id: string, slot: { snapshot: PersistedChatSession }): Promise<void> {
    return this.afterInitialization(id, async () => {
      if (this.queued.get(id) === slot) this.queued.delete(id)
      const existing = await this.read(id)
      if (existing && 'deleted' in existing) throw new Error('Чат уже удалён.')
      await this.write(slot.snapshot)
    })
  }

  remove(id: string): Promise<void> {
    // A later save must queue behind the tombstone even during initialization.
    this.queued.delete(id)
    return this.afterInitialization(id, async () => {
      await this.write({ id, deleted: true })
    })
  }

  private afterInitialization(id: string, operation: () => Promise<void>): Promise<void> {
    // Capture the current initialization before queuing the write, since migration also uses per-chat queues.
    return this.initialization.then(() => this.enqueue(id, operation))
  }

  async flush(): Promise<void> {
    await this.initialization
    await Promise.allSettled(this.pending.values())
  }
}
