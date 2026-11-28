import { AttachmentResolver } from './AttachmentResolver'
import type { AgentTaskState, Blackboard } from './Blackboard'
import { ContextCompactor, type OpenAiMessage } from './ContextCompactor'
import type { RunJournalCheckpoint } from './RunJournal'
import type { AgentEvent, AgentHistoryMessage } from '../../../shared/agentEvents'

export interface HistoryJournalOptions {
  messages: OpenAiMessage[]
  blackboard: Blackboard
  initialTaskState: AgentTaskState
  resumed: boolean
  isChildRun: boolean
  onRunCheckpoint?: (checkpoint: RunJournalCheckpoint) => Promise<void> | void
  emitEvent: (evt: AgentEvent) => void
}

/**
 * Manages run history snapshots, internal context message filtering,
 * and journal checkpoints without altering the external event/journal schema.
 */
export class HistoryJournalHelper {
  private historyStart: number
  private historySnapshot: OpenAiMessage[] | null

  constructor(private readonly options: HistoryJournalOptions) {
    this.historyStart = options.messages.length
    this.historySnapshot = options.resumed
      ? options.messages.slice(1).filter((message) => !HistoryJournalHelper.isInternalContextMessage(message))
      : null
  }

  static isInternalContextMessage(message: OpenAiMessage): boolean {
    return (
      message.name === 'zipply_task_state_v1' ||
      message.name === ContextCompactor.RUNTIME_CONTEXT_NAME ||
      message.name === ContextCompactor.RESUME_CONTEXT_NAME
    )
  }

  static toSavedHistory(input: OpenAiMessage[]): AgentHistoryMessage[] {
    return input.flatMap(({ responsesOutput: _responsesOutput, ...message }) => {
      const content = AttachmentResolver.withoutGeneratedImages(message.content)
      if (message.name === ContextCompactor.TOOL_ATTACHMENTS_NAME && Array.isArray(content) && content.length === 0) {
        return []
      }
      return [
        message.role === 'assistant' && message.tool_calls?.length && typeof content === 'string' && content.trim()
          ? { ...message, content, isProgressUpdate: true }
          : { ...message, content }
      ]
    })
  }

  historySinceStart(): AgentHistoryMessage[] {
    const tail = HistoryJournalHelper.toSavedHistory(
      this.options.messages
        .slice(this.historyStart)
        .filter((message) => !HistoryJournalHelper.isInternalContextMessage(message))
    )
    if (!this.historySnapshot) return tail
    return [
      {
        role: 'assistant',
        name: 'zipply_context_snapshot',
        content: JSON.stringify(HistoryJournalHelper.toSavedHistory(this.historySnapshot))
      },
      ...tail
    ]
  }

  checkpoint(appliedSteers?: readonly string[], batchStart?: number): RunJournalCheckpoint {
    const { messages, blackboard, initialTaskState } = this.options
    let source = messages.slice(1)
    if (batchStart !== undefined) {
      // Preserve only matching tool call/result pairs if the run stops inside a batch.
      const assistant = messages[batchStart]
      const results = messages.slice(batchStart + 1)
      const finished = new Set(results.map((message) => message.tool_call_id))
      const calls = assistant.tool_calls?.filter((call) => finished.has(call.id))
      source = [
        ...messages.slice(1, batchStart),
        ...(calls?.length ? [{ ...assistant, tool_calls: calls }, ...results] : [])
      ]
    }
    return {
      history: HistoryJournalHelper.toSavedHistory(
        source.filter((message) => !HistoryJournalHelper.isInternalContextMessage(message))
      ),
      taskState: blackboard.getTaskState() ?? initialTaskState,
      appliedSteers
    }
  }

  resetAfterCompaction(): void {
    this.historySnapshot = this.options.messages
      .slice(1)
      .filter((message) => !HistoryJournalHelper.isInternalContextMessage(message))
    this.historyStart = this.options.messages.length
  }

  async checkpointSteers(appliedSteers?: readonly string[]): Promise<void> {
    if (!this.options.isChildRun && this.options.onRunCheckpoint) {
      await this.options.onRunCheckpoint(this.checkpoint(appliedSteers))
    }
  }

  advanceHistorySegment(): void {
    this.historySnapshot = null
    this.historyStart = this.options.messages.length
  }

  async publishHistory(appliedSteers?: readonly string[]): Promise<void> {
    await this.checkpointSteers(appliedSteers)
    this.options.emitEvent({ type: 'history', messages: this.historySinceStart() })
  }
}
