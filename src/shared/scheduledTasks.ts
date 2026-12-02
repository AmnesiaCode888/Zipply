export interface ScheduledTask {
  id: string
  sessionId: string
  prompt: string
  runAt: number
  kind?: 'reminder'
}

export interface ScheduledTaskCheck {
  sessionIds: string[]
  idleSessionIds: string[]
}

export function scheduledTaskMessage(task: ScheduledTask): string {
  return `Отложенная задача\n\n${task.prompt}`
}
