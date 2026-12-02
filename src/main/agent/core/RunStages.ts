import type { AgentEvent } from '../../../shared/agentEvents'
import type { StageControlPayload } from '../tools/StageMessageTool'

export class RunStages {
  private sequence = 0
  private currentId?: string

  constructor(private readonly runId: string, private readonly emit: (event: AgentEvent) => void) {}

  get activeId(): string | undefined {
    return this.currentId
  }

  close(message?: string, roundId?: string): void {
    if (!this.currentId) return
    this.emit({
      type: 'stage_rewrite',
      stageId: this.currentId,
      ...(message ? { message } : {}),
      state: 'done',
      ...(roundId ? { roundId } : {})
    })
    this.currentId = undefined
  }

  apply(control: StageControlPayload, roundId: string): void {
    if (control.action === 'start') {
      this.close(control.previousResult, roundId)
      this.open(control.message, roundId, true)
    } else if (this.currentId) {
      this.close(control.message, roundId)
    } else {
      const stageId = this.open(control.message, roundId, false)
      this.emit({ type: 'stage_rewrite', stageId, message: control.message, state: 'done', roundId })
    }
  }

  private open(message: string, roundId: string, active: boolean): string {
    const stageId = `${this.runId}:stage_${++this.sequence}`
    if (active) this.currentId = stageId
    this.emit({ type: 'stage_start', stageId, message, roundId })
    return stageId
  }
}
