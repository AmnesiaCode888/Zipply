import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ScheduledTask } from '../../shared/scheduledTasks'
import { writeFileAtomic } from './pathUtils'

interface StoredTask extends ScheduledTask {
  workspace: string
}

const taskIdPattern = /^[0-9a-f-]{36}$/
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

export class ScheduledTaskStore {
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private readonly announcedReminders = new Set<string>()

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
    return this.pending().filter(task => task.sessionId === sessionId).map(this.publicTask)
  }

  nextDue(sessionIds: ReadonlySet<string>): ScheduledTask | null {
    const now = Date.now()
    const task = this.pending().find(item => item.runAt <= now && sessionIds.has(item.sessionId))
    return task ? this.publicTask(task) : null
  }

  takeDueReminderAlerts(sessionIds: ReadonlySet<string>): ScheduledTask[] {
    const now = Date.now()
    const reminders = this.pending().filter(task => task.kind === 'reminder' && task.runAt <= now
      && sessionIds.has(task.sessionId) && !this.announcedReminders.has(task.id))
    for (const reminder of reminders) this.announcedReminders.add(reminder.id)
    return reminders.map(this.publicTask)
  }

  private publicTask({ id, sessionId, prompt, runAt, kind }: StoredTask): ScheduledTask {
    return { id, sessionId, prompt, runAt, ...(kind ? { kind } : {}) }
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
    if (task?.sessionId !== sessionId || task.runAt > Date.now() || !this.remove(id)) return null
    // Removing the pending record is the claim. A retry cannot repeat an agent turn.
    this.refresh()
    if (task.kind === 'reminder') return this.publicTask(task)
    let currentWorkspace: string
    try { currentWorkspace = fs.realpathSync(workspace) }
    catch { throw new Error('Рабочая папка отложенной задачи недоступна.') }
    if (path.relative(task.workspace, currentWorkspace) !== '') {
      throw new Error('Рабочая папка чата изменилась с момента планирования задачи.')
    }
    return this.publicTask(task)
  }

  private remove(id: string): boolean {
    this.announcedReminders.delete(id)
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
      const tasks = this.pending()
      const future = tasks.find(task => task.runAt > now)
      if (future) delay = Math.min(future.runAt - now, 60_000)
      if (tasks[0] && tasks[0].runAt <= now) this.notify()
    } catch (error) {
      console.warn('[ScheduledTaskStore] Ошибка планировщика', error)
      delay = 60_000
    }
    if (delay !== undefined) this.timer = setTimeout(() => this.refresh(), delay)
  }
}
