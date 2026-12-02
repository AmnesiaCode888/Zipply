import type { ScheduledTask } from '../../../shared/scheduledTasks'
import type { ScheduledTaskStore } from '../../services/ScheduledTaskStore'
import {
  ToolBase,
  type ToolApprovalRequest,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult
} from '../core/ToolBase'
import { parseToolArgs } from './fs/fsShared'

function parseRunAt(value: unknown): number {
  if (typeof value !== 'string') return NaN
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/u.exec(value)
  if (!match) return NaN
  const localTime = `${match[1]}${match[2] ?? ':00'}`
  const calendar = new Date(`${localTime}Z`)
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 19) !== localTime.slice(0, 19)) return NaN
  if (match[3]) return Date.parse(value)
  const localDate = new Date(localTime)
  const localClock = localDate.getTime() - localDate.getTimezoneOffset() * 60_000
  // During a daylight-saving gap the parser moves the time forward. Require the requested wall time.
  return localClock === calendar.getTime() ? localDate.getTime() : NaN
}

function formatTask(task: ScheduledTask): string {
  return `${task.id} · ${new Date(task.runAt).toISOString()} · ${task.prompt}`
}

export class ScheduleTaskTool extends ToolBase {
  constructor(
    private readonly tasks: ScheduledTaskStore,
    private readonly sessionId: string,
    private readonly workspace: string,
    private readonly onReminderChange?: (taskId: string, runAt?: number) => void
  ) { super() }

  get name(): string { return 'schedule_task' }

  get description(): string {
    return 'One-time schedules in this chat (runs when open & idle): remind (delay_seconds/run_at, optional prompt), create (self-contained prompt+time), list, cancel (id>=8 chars). Confirm briefly; omit ID.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      action: { type: 'string', enum: ['remind', 'create', 'list', 'cancel'], description: 'Use remind for a notification or create for a future agent turn.', required: true },
      prompt: { type: 'string', description: 'Required task instructions for create. Optional literal notification text for remind.', maxLength: 8000 },
      delay_seconds: { type: 'integer', minimum: 1, description: 'Seconds from scheduling, used for relative requests. Takes precedence over run_at if both are sent.' },
      run_at: { type: 'string', description: 'Future ISO 8601 timestamp for absolute requests, e.g. 2027-03-01T14:30 (local) or 2027-03-01T14:30+03:00.' },
      id: { type: 'string', description: 'Task ID or unique prefix of at least eight characters (cancel).' }
    }
  }

  getExecutionPolicy(args: Record<string, unknown> = {}): ToolExecutionPolicy {
    return {
      domain: 'meta',
      mutates: args.action === 'remind' || args.action === 'create' || args.action === 'cancel',
      modifiesFiles: false,
      parallelSafe: false,
      cacheable: false,
      hideFromActivity: true,
      skipApproval: args.action === 'remind'
    }
  }

  getApprovalRequest(args: Record<string, unknown>): ToolApprovalRequest | undefined {
    if (args.action !== 'create' && args.action !== 'cancel') return undefined
    const when = typeof args.delay_seconds === 'number'
      ? `через ${args.delay_seconds} сек. после подтверждения`
      : new Date(parseRunAt(args.run_at)).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'long' })
    return {
      kind: 'scheduled_task',
      approvalPolicy: 'respect_access_mode',
      command: args.action === 'create' ? 'Запланировать отложенную задачу' : 'Отменить отложенную задачу',
      details: args.action === 'create' ? `${when}\n${args.prompt}` : String(args.id)
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (args?.action === 'list') return null
    if (args?.action === 'cancel') {
      return typeof args.id === 'string' && /^[0-9a-f]{8}[0-9a-f-]{0,28}$/i.test(args.id.trim()) ? null : 'Укажите ID задачи.'
    }
    if (args?.action !== 'create' && args?.action !== 'remind') return 'Укажите action: remind, create, list или cancel.'
    if ((args.action === 'create' || args.prompt !== undefined)
      && (typeof args.prompt !== 'string' || args.prompt.length > 8000 || (args.action === 'create' && !args.prompt.trim()))) {
      return 'Укажите текст задачи длиной от 1 до 8000 символов.'
    }
    if (args.delay_seconds !== undefined && (typeof args.delay_seconds !== 'number' || !Number.isSafeInteger(args.delay_seconds) || args.delay_seconds < 1)) {
      return 'Укажите delay_seconds целым положительным числом.'
    }
    const now = Date.now()
    const runAt = typeof args.delay_seconds === 'number' ? now + args.delay_seconds * 1000 : parseRunAt(args.run_at)
    return Number.isFinite(new Date(runAt).getTime()) && runAt > now ? null : 'Укажите корректное будущее время или задержку.'
  }

  async execute(argumentsJson: string, _blackboard: unknown, signal?: AbortSignal): Promise<ToolResult> {
    const error = this.validate(argumentsJson)
    if (error) return { formattedContent: error, error: true }
    const args = parseToolArgs(argumentsJson)!
    signal?.throwIfAborted()
    if (args.action === 'list') {
      const tasks = this.tasks.list(this.sessionId)
      return { formattedContent: tasks.length ? tasks.map(formatTask).join('\n') : 'В этом чате нет ожидающих задач.' }
    }
    if (args.action === 'cancel') {
      const prefix = String(args.id).trim().toLowerCase()
      const matches = this.tasks.list(this.sessionId).filter(task => task.id.startsWith(prefix))
      if (matches.length > 1) return { formattedContent: 'Этому префиксу соответствует несколько задач. Укажите полный ID.', error: true }
      const cancelled = matches.length === 1 && this.tasks.cancel(this.sessionId, matches[0].id)
      if (cancelled && matches[0].kind === 'reminder') this.onReminderChange?.(matches[0].id)
      return { formattedContent: cancelled ? 'Задача отменена.' : 'Ожидающая задача с таким ID в этом чате не найдена.', error: !cancelled }
    }
    const runAt = typeof args.delay_seconds === 'number' ? Date.now() + args.delay_seconds * 1000 : parseRunAt(args.run_at)
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
    const task = await this.tasks.create(this.sessionId, this.workspace, prompt, runAt, args.action === 'remind' ? 'reminder' : undefined)
    if (signal?.aborted) {
      this.tasks.cancel(this.sessionId, task.id)
      signal.throwIfAborted()
    }
    if (task.kind === 'reminder') this.onReminderChange?.(task.id, task.runAt)
    return { formattedContent: `Задача сохранена. ${formatTask(task)}`, data: task }
  }
}
