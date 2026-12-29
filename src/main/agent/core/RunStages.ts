import type { AgentEvent, StagePublication } from '../../../shared/agentEvents'
import type { ChatAttachment } from '../../../shared/attachments'
import type { StageControlPayload } from '../tools/StageMessageTool'
import { TurnMessages } from './TurnMessages'

type Owner = { id: string; revision: number }
const noteKey = (control: StageControlPayload) => [control.action, control.message, control.previousResult].join('\n')
export interface StageSnapshot {
  activeId?: string
  lastId?: string
  lastNote?: string
  lastItems: string[]
  failures: Array<[string, { actionId: string; target: string; pending: boolean }]>
  actions: string[]
  reports?: ReturnType<TurnMessages['snapshot']>
  replyFiles?: string[]
  stageFiles?: string[]
}

export class RunStages {
  readonly messages = new TurnMessages()
  private sequence = 0
  private currentId?: string
  private lastId?: string
  private lastNote?: string

  private readonly published = new Set<string>()
  private readonly replyFiles = new Set<string>()
  private readonly stageFiles = new Set<string>()
  private readonly failures = new Map<string, { actionId: string; target: string; pending: boolean }>()
  private actions: string[] = []
  private publishingId?: string
  private emitted = 0

  constructor(private readonly runId: string, private readonly send: (event: AgentEvent) => void) {}

  restore(snapshot?: StageSnapshot): void {
    if (!snapshot) return
    this.currentId = snapshot.activeId
    this.lastId = snapshot.lastId
    this.lastNote = snapshot.lastNote
    this.messages.restore(snapshot.reports)
    for (const id of snapshot.replyFiles ?? []) this.replyFiles.add(id)
    for (const id of snapshot.stageFiles ?? []) this.stageFiles.add(id)
    this.actions = snapshot.actions.slice(-16)
    for (const id of snapshot.lastItems) this.published.add(id)
    for (const [key, record] of snapshot.failures) this.failures.set(key, record)
  }

  snapshot(): StageSnapshot {
    return { activeId: this.currentId, lastId: this.lastId, lastNote: this.lastNote,
      lastItems: [...this.published].slice(-64), failures: [...this.failures], actions: this.actions.slice(),
      reports: this.messages.snapshot(), replyFiles: [...this.replyFiles], stageFiles: [...this.stageFiles] }
  }

  private emit(event: AgentEvent): void {
    if (event.type !== 'stage_start' && event.type !== 'stage_rewrite' &&
        event.type !== 'assistant_message' && event.type !== 'assistant_attachments') return
    const itemId = this.publishingId ?? this.runId + ':stage_event:' + this.emitted
    this.emitted++
    this.send({ ...event, itemId, eventId: [itemId, event.type, 'stageId' in event ? event.stageId : ''].join('/') })
  }

  observe(actionId: string, owner: Owner | undefined, targetKey: string, target: string, state: 'failed' | 'pending' | 'ok'): void {
    const key = JSON.stringify([owner?.id, targetKey])
    if (state === 'ok') this.failures.delete(key)
    else this.failures.set(key, { actionId, target, pending: state === 'pending' })
    this.actions = [...this.actions, actionId].slice(-16)
  }

  private repeatsStage(control: StageControlPayload): boolean {
    return noteKey(control) === this.lastNote && ((control.action === 'start' && !!this.currentId) ||
      (control.action === 'finish' && !this.currentId && !this.actions.length))
  }

  publish(control: StageControlPayload | undefined, itemId: string, roundId: string, owner: Owner | undefined,
    cancelled = false): { publication: StagePublication; accepted: StageControlPayload | null } {
    const open = [...this.failures].filter(([key]) => JSON.parse(key)[0] === (owner?.id ?? null)).map(([, failure]) => failure)
    const failure = open.find(f => !f.pending) ?? open[0]
    const publication: StagePublication = {
      itemId, roundId, delivery: cancelled ? 'cancelled' : 'rejected',
      outcome: failure ? (failure.pending ? 'pending' : 'failed') : 'reported',
      relatedActionIds: [...new Set([...this.actions, ...open.map(f => f.actionId)])],
      ...(owner && { stepId: owner.id, revision: owner.revision })
    }
    if (!control || cancelled) return { publication, accepted: null }
    if (this.published.has(itemId)) {
      publication.delivery = 'duplicate'
      return { publication, accepted: null }
    }
    const accepted = { ...control }
    // A standalone report may explain a failure. Only the phase outcome is replaced.
    if (failure) {
      const problem = (failure.pending ? 'Действие ещё выполняется' : 'Не удалось завершить действие') +
        (failure.target ? ' — ' + failure.target : '')
      if (control.action === 'finish') accepted.message = problem
      else if (control.previousResult || this.currentId && (control.action === 'start' || control.action === 'message')) {
        accepted.previousResult = problem
      }
    }
    const sameStage = this.repeatsStage(accepted)
    // An attachment alone has no caption in the reply or on an existing
    // activity card. Keep only a real fallback title or a new chat message
    // so provider replay cannot present an unseen caption as delivered.
    if (control.action === 'attach' && control.target !== 'new_message' &&
        (control.target !== 'stage' || this.currentId || this.lastId)) accepted.message = ''
    // Deduplicate within each destination. A file can legitimately appear in
    // the final reply even if it was already attached to an activity card.
    const sentFiles = control.target === 'stage' ? this.stageFiles
      : control.target === 'reply' || (!control.target && control.action === 'attach') ? this.replyFiles : undefined
    const versions: string[] = []
    if (control.attachments && sentFiles) {
      const newStage = sentFiles === this.stageFiles && !sameStage &&
        (control.action === 'start' || (control.action === 'finish' && !this.currentId))
      accepted.attachments = control.attachments.filter((file, i) => {
        const key = control.attachmentVersions?.[i] ?? file.id
        if (!newStage && sentFiles.has(key)) return false
        versions.push(key)
        return true
      })
      if (!accepted.attachments.length) delete accepted.attachments
    }
    if (control.action === 'finish' && control.target === 'new_message' && accepted.attachments &&
        this.messages.has('', accepted.attachments.map((file, i) => control.attachmentVersions?.[i] ?? file.id))) {
      delete accepted.attachments
    }
    if (sameStage && accepted.attachments?.length) {
      // Only the files are new. Do not start a second card, reset action
      // evidence or let the same previous_result advance the plan again.
      accepted.target ??= control.action === 'start' ? 'stage' : 'reply'
      accepted.action = 'attach'
      accepted.message = ''
      delete accepted.previousResult
    }
    const before = this.emitted
    this.publishingId = itemId
    try { this.apply(accepted, roundId, control.attachmentVersions) } finally { this.publishingId = undefined }
    this.published.add(itemId)
    if (this.published.size > 64) this.published.delete(this.published.values().next().value!)
    if (this.emitted === before) {
      publication.delivery = 'duplicate'
      return { publication, accepted: null }
    }
    publication.delivery = 'published'
    for (const version of versions) sentFiles?.add(version)
    publication.stageId = this.currentId ?? this.lastId
    if (accepted.attachments?.length) publication.attachmentRefs = accepted.attachments.map(file => file.id)
    if (accepted.action === 'start' || accepted.action === 'finish') this.actions = []
    return { publication, accepted }
  }

  endTurn(): void {
    this.close()
    this.lastId = undefined
    this.lastNote = undefined
    this.actions = []
    this.messages.restore()
    this.replyFiles.clear()
    this.stageFiles.clear()
    // Keep evidence for open plan steps, not unrelated failures from a prior request.
    for (const key of this.failures.keys()) if (JSON.parse(key)[0] === null) this.failures.delete(key)
  }

  get activeId(): string | undefined {
    return this.currentId
  }

  get hasReplyFiles(): boolean {
    return this.replyFiles.size > 0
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

  apply(control: StageControlPayload, roundId: string, versions = control.attachmentVersions): void {
    const attachments = control.attachments?.length ? control.attachments : undefined
    const standalone = control.action === 'message' || (control.action === 'attach' && control.target === 'new_message')
    const files = attachments?.map((file, i) => versions?.[i] ?? file.id)
    if (standalone && this.messages.has(control.message, files)) return
    // Consecutive identical progress reports should not create extra cards.
    if (!attachments && this.repeatsStage(control)) return
    if (control.action === 'attach' && !attachments) return
    if (control.action !== 'attach' || (standalone && control.message)) {
      this.lastNote = standalone ? undefined : noteKey(control)
    }
    const target = control.target ?? (
      control.action === 'start'
        ? 'stage'
        : control.action === 'message'
          ? 'new_message'
          : 'reply'
    )

    if (standalone) {
      this.close(control.previousResult === control.message ? undefined : control.previousResult, roundId)
      if (control.message || attachments) {
        this.emit({
          type: 'assistant_message',
          ...(control.message ? { message: control.message } : {}),
          ...(attachments ? { attachments } : {}),
          roundId
        })
        this.messages.remember(control.message, files)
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
    } else if (this.currentId) {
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
      this.messages.remember('', files)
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
    this.stageFiles.clear()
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
