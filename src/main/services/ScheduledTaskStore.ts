import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ScheduledTask } from '../../shared/scheduledTasks'
import { writeFileAtomic } from './pathUtils'

interface StoredTask extends ScheduledTask {
  workspace: string
}

const RETRY_DELAY_MS = 30_000
const taskIdPattern = /^[0-9a-f-]{36}$/
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

export class ScheduledTaskStore {
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private readonly announcedReminders = new Set<string>()
  private readonly blocked = new Map<string, { retryAt: number; reason: string }>()

  constructor(private readonly directory: string, private readonly notify: () => void) {}

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
  }

  private read(id: string): StoredTask | undefined {
    if (!taskIdPattern.test(id)) return
    try {
      const task: Partial<StoredTask> = JSON.parse(fs.readFileSync(this.file(id), 'utf8'))
      if (task?.id !== id || typeof task.sessionId !== 'string' || typeof task.prompt !== 'string'
        || typeof task.runAt !== 'number' || !Number.isFinite(task.runAt)
        || (task.kind !== undefined && task.kind !== 'reminder')
        || typeof task.workspace !== 'string' || !path.isAbsolute(task.workspace)) return
      return task as StoredTask
    } catch (error) {
      if (!missing(error)) console.warn('[ScheduledTaskStore] Не удалось прочитать задачу', id, error)
      return undefined
    }
  }

  private file(id: string): string {
    return path.join(this.directory, `${id}.json`)
  }

  private pending(): StoredTask[] {
    let files: string[]
    try { files = fs.readdirSync(this.directory) }
    catch (error) {
      if (missing(error)) return []
      throw error
    }
    return files.filter(name => name.endsWith('.json'))
      .flatMap(name => this.read(name.slice(0, -5)) ?? [])
      .sort((left, right) => left.runAt - right.runAt || left.id.localeCompare(right.id))
  }

  list(sessionId: string): ScheduledTask[] {
    return this.pending().filter(task => task.sessionId === sessionId).map(task => this.publicTask(task))
  }

  nextDue(sessionIds: ReadonlySet<string>): ScheduledTask | null {
    const now = Date.now()
    const task = this.pending().find(item => this.eligibleAt(item) <= now && sessionIds.has(item.sessionId))
    return task ? this.publicTask(task) : null
  }

  takeDueReminderAlerts(sessionIds: ReadonlySet<string>): ScheduledTask[] {
    const now = Date.now()
    const reminders = this.pending().filter(task => task.kind === 'reminder' && task.runAt <= now
      && sessionIds.has(task.sessionId) && !this.announcedReminders.has(task.id))
    for (const reminder of reminders) this.announcedReminders.add(reminder.id)
    return reminders.map(task => this.publicTask(task))
  }

  private publicTask({ id, sessionId, prompt, runAt, kind }: StoredTask): ScheduledTask {
    const reason = this.blocked.get(id)?.reason
    return { id, sessionId, prompt, runAt, ...(kind ? { kind } : {}), ...(reason ? { blockedReason: reason } : {}) }
  }

  async create(sessionId: string, workspace: string, prompt: string, runAt: number, kind?: ScheduledTask['kind']): Promise<ScheduledTask> {
    const task: StoredTask = { id: randomUUID(), sessionId, workspace: kind === 'reminder' ? workspace : fs.realpathSync(workspace), prompt, runAt, kind }
    await writeFileAtomic(this.file(task.id), JSON.stringify(task), 0o600)
    this.refresh()
    return this.publicTask(task)
  }

  cancel(sessionId: string, id: string): boolean {
    const task = this.read(id)
    if (task?.sessionId !== sessionId || !this.remove(id)) return false
    this.refresh()
    return true
  }

  discardSession(sessionId: string): void {
    for (const task of this.list(sessionId)) this.remove(task.id)
    this.refresh()
  }

  claim(sessionId: string, id: string, workspace: string): ScheduledTask | null {
    const task = this.read(id)
    if (task?.sessionId !== sessionId || task.runAt > Date.now()) return null
    if (task.kind !== 'reminder') {
      let currentWorkspace: string
      try {
        currentWorkspace = fs.realpathSync(workspace)
        if (!fs.statSync(currentWorkspace).isDirectory()) throw new Error('not a directory')
      } catch {
        return this.defer(task, 'Рабочая папка отложенной задачи недоступна.')
      }
      if (path.relative(task.workspace, currentWorkspace) !== '') {
        return this.defer(task, 'Рабочая папка чата изменилась с момента планирования задачи.')
      }
    }

    // Only a valid launch claims the task. Repeated launches cannot run it twice.
    if (!this.remove(id)) return null
    this.refresh()
    return this.publicTask(task)
  }

  private defer(task: StoredTask, reason: string): never {
    this.blocked.set(task.id, { retryAt: Date.now() + RETRY_DELAY_MS, reason })
    this.refresh()
    throw new Error(reason + ' Задача сохранена и будет проверена повторно.')
  }

  private eligibleAt(task: StoredTask): number {
    return Math.max(task.runAt, this.blocked.get(task.id)?.retryAt ?? 0)
  }

  private remove(id: string): boolean {
    this.announcedReminders.delete(id)
    this.blocked.delete(id)
    try { fs.unlinkSync(this.file(id)); return true }
    catch (error) {
      if (missing(error)) return false
      throw error
    }
  }

  refresh(): void {
    clearTimeout(this.timer)
    if (this.stopped) return
    let delay: number | undefined
    try {
      const now = Date.now()
      const dueAt = this.pending().map(task => this.eligibleAt(task))
      const future = dueAt.filter(time => time > now)
      if (future.length) delay = future.reduce((next, time) => Math.min(next, time - now), 60_000)
      if (dueAt.some(time => time <= now)) this.notify()
    } catch (error) {
      console.warn('[ScheduledTaskStore] Ошибка планировщика', error)
      delay = 60_000
    }
    if (delay !== undefined) this.timer = setTimeout(() => this.refresh(), delay)
  }
}
