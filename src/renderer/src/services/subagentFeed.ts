import type { AgentEvent } from '../../../shared/agentEvents'
import type { SubagentSnapshot, SubagentStatus } from '../../../shared/subagents'
import type { Message, MessageBlock } from '../types/chat'
import { applyEventsToMessages, finalizeStreamingBlocks } from './agentEventReducer'

const ACTIVE_STATUSES = new Set<SubagentStatus>(['queued', 'running', 'stopping'])

export function isSubagentActive(status: SubagentStatus): boolean {
  return ACTIVE_STATUSES.has(status)
}

export function createSubagentTaskMessage(snapshot: SubagentSnapshot): Message {
  return {
    id: `subagent:${snapshot.id}:task`,
    role: 'user',
    content: snapshot.task
  }
}

export function createEmptySubagentAssistantMessage(snapshot: SubagentSnapshot): Message {
  return {
    id: `subagent:${snapshot.id}:assistant`,
    role: 'assistant',
    blocks: [],
    isStreaming: isSubagentActive(snapshot.status)
  }
}

function finalizeInactiveBlocks(blocks: MessageBlock[]): MessageBlock[] {
  const next = [...blocks]
  finalizeStreamingBlocks(next)
  return next.map((block) => {
    if (block.type === 'tool' && block.tool.status === 'running') {
      return { ...block, tool: { ...block.tool, status: 'error' } }
    }
    return block
  })
}

export function syncSubagentMessageWithSnapshot(message: Message, snapshot: SubagentSnapshot): Message {
  const active = isSubagentActive(snapshot.status)
  let blocks = message.blocks ? [...message.blocks] : []
  if (!active) {
    blocks = finalizeInactiveBlocks(blocks)
    if (snapshot.status === 'failed' && snapshot.error) {
      const hasErrorBlock = blocks.some(
        (block) => block.type === 'text' && (block.id.startsWith('err-') || block.id.startsWith('subagent-err:') || block.content.startsWith('⚠️'))
      )
      if (!hasErrorBlock) {
        blocks.push({
          type: 'text',
          id: `subagent-err:${snapshot.id}`,
          content: `⚠️ ${snapshot.error}`,
          isStreaming: false
        })
      }
    } else {
      const hasVisibleText = blocks.some((block) => block.type === 'text' && !block.isActivity && block.content.trim())
      const summary = snapshot.summary?.trim()
      if (!hasVisibleText && summary && summary !== '(субагент не вернул текстового отчёта)') {
        blocks.push({
          type: 'text',
          id: `subagent-summary:${snapshot.id}`,
          content: summary,
          isStreaming: false
        })
      }
    }
  }
  return {
    ...message,
    blocks,
    isStreaming: active
  }
}

export function buildSubagentAssistantMessage(snapshot: SubagentSnapshot, events: AgentEvent[]): Message {
  const base = createEmptySubagentAssistantMessage(snapshot)
  const reduced = events.length > 0 ? applyEventsToMessages([base], events, base.id)[0] : base
  return syncSubagentMessageWithSnapshot(reduced, snapshot)
}

export function applySubagentLiveEvent(
  current: Message | undefined,
  snapshot: SubagentSnapshot,
  event: AgentEvent
): Message {
  const base = current ?? createEmptySubagentAssistantMessage(snapshot)
  const withStreaming: Message = isSubagentActive(snapshot.status) && !base.isStreaming
    ? { ...base, isStreaming: true }
    : base
  const reduced = applyEventsToMessages([withStreaming], [event], withStreaming.id)[0]
  return syncSubagentMessageWithSnapshot(reduced, snapshot)
}
