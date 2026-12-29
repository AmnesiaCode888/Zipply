import type { PlanStep, PlanTotals } from './agentPlan'
import type { AgentContextStatus, AgentHistoryMessage } from './agentEvents'
import type { ChatAttachment, UserMessageSegment } from './attachments'
import type { SubagentSnapshot } from './subagents'

export const CHAT_STORAGE_KEY = 'zipply_chat_sessions_v1'

export type PersistedToolType = 'file_edit' | 'terminal' | 'file_read' | 'search' | 'thinking' | 'folder'

export interface PersistedToolBlock {
  type: 'tool'
  id: string
  roundId?: string
  tool: {
    id: string
    type: PersistedToolType
    icon?: 'plan' | 'branch' | 'code' | 'plugins'
    terminalSessionId?: string
    imagePaths?: string[]
    label: string
    targetName?: string
    status?: 'running' | 'completed' | 'error'
    diff?: { added?: number; removed?: number }
  }
}

export interface PersistedTextBlock {
  type: 'text' | 'thinking'
  id: string
  content: string
  isActivity?: boolean
  autoStage?: boolean
  plan?: PlanStep[]
  planTotals?: PlanTotals
  roundId?: string
  attachments?: ChatAttachment[]
}

export interface PersistedSubagentBlock { type: 'subagent'; id: string; agent: SubagentSnapshot }

export type PersistedBlock = PersistedToolBlock | PersistedTextBlock | PersistedSubagentBlock

export interface PersistedChatMessage {
  id: string
  role: 'user' | 'assistant'
  content?: string
  attachments?: ChatAttachment[]
  segments?: UserMessageSegment[]
  blocks?: PersistedBlock[]
  agentHistory?: AgentHistoryMessage[]
  pollVotes?: (number | null)[]
  checkpointId?: string
  historyLength?: number
}

export interface PersistedChatSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  folderPath?: string
  contextStatus?: AgentContextStatus
  messages: PersistedChatMessage[]
}


export type ChatSessionSummary = Omit<PersistedChatSession, 'messages'>
