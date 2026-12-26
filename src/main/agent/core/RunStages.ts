import type { AgentEvent } from '../../../shared/agentEvents'
import type { ChatAttachment } from '../../../shared/attachments'
import type { StageControlPayload } from '../tools/StageMessageTool'

export class RunStages {
  private sequence = 0
  private currentId?: string
  private lastId?: string
  private lastNote?: string

  constructor(private readonly runId: string, private readonly emit: (event: AgentEvent) => void) {}

  endTurn(): void {
    this.close()
    this.lastId = undefined
    this.lastNote = undefined
  }

  get activeId(): string | undefined {
    return this.currentId
  }

  close(message?: string, roundId?: string, attachments?: ChatAttachment[]): void {
    if (!this.currentId) return
    const stageId = this.currentId
    this.lastId = stageId
    this.currentId = undefined
    this.emit({
      type: 'stage_rewrite',
      stageId,
      ...(message ? { message } : {}),
      state: 'done',
      ...(attachments?.length ? { attachments } : {}),
      ...(roundId ? { roundId } : {})
    })
  }

  apply(control: StageControlPayload, roundId: string): void {
    const attachments = control.attachments?.length ? control.attachments : undefined
    // Consecutive identical progress reports should not create extra cards.
    const note = [control.action, control.message, control.previousResult].join('\n')
    if (!attachments && note === this.lastNote && (control.action === 'message' ||
      (control.action === 'start' && this.currentId))) return
    this.lastNote = attachments ? undefined : note
    const target = control.target ?? (
      control.action === 'start'
        ? 'stage'
        : control.action === 'message'
          ? 'new_message'
          : 'reply'
    )

    if (control.action === 'message' || (control.action === 'attach' && target === 'new_message')) {
      this.close(control.previousResult, roundId)
      if (control.message || attachments) {
        this.emit({
          type: 'assistant_message',
          ...(control.message ? { message: control.message } : {}),
          ...(attachments ? { attachments } : {}),
          roundId
        })
      }
      return
    }

    if (control.action === 'attach') {
      if (!attachments) return
      if (target === 'stage') {
        if (this.currentId) {
          this.emit({
            type: 'stage_rewrite',
            stageId: this.currentId,
            state: 'working',
            attachments,
            roundId
          })
        } else if (this.lastId) {
          this.emit({
            type: 'stage_rewrite',
            stageId: this.lastId,
            state: 'done',
            attachments,
            roundId
          })
        } else {
          const fallbackTitle = control.message || 'Файлы этапа'
          const stageId = this.open(fallbackTitle, roundId, false, attachments)
          this.emit({
            type: 'stage_rewrite',
            stageId,
            message: fallbackTitle,
            state: 'done',
            attachments,
            roundId
          })
        }
      } else {
        this.emit({ type: 'assistant_attachments', attachments, roundId })
      }
      return
    }

    if (control.action === 'start') {
      this.close(control.previousResult, roundId)
      this.open(control.message, roundId, true, target === 'stage' ? attachments : undefined)
      if (attachments && target === 'reply') {
        this.emit({ type: 'assistant_attachments', attachments, roundId })
      }
      return
    }

    if (this.currentId) {
      this.close(control.message, roundId, target === 'stage' ? attachments : undefined)
    } else {
      const stageId = this.open(control.message, roundId, false, target === 'stage' ? attachments : undefined)
      this.emit({
        type: 'stage_rewrite',
        stageId,
        message: control.message,
        state: 'done',
        ...(target === 'stage' && attachments ? { attachments } : {}),
        roundId
      })
    }

    if (attachments && target === 'new_message') {
      this.emit({ type: 'assistant_message', attachments, roundId })
    } else if (attachments && target === 'reply') {
      this.emit({ type: 'assistant_attachments', attachments, roundId })
    }
  }

  private open(
    message: string,
    roundId: string,
    active: boolean,
    attachments?: ChatAttachment[]
  ): string {
    const stageId = `${this.runId}:stage_${++this.sequence}`
    this.lastId = stageId
    if (active) this.currentId = stageId
    this.emit({
      type: 'stage_start',
      stageId,
      message,
      ...(attachments?.length ? { attachments } : {}),
      roundId
    })
    return stageId
  }
}
