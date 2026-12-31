import type { AgentContentPart, ChatAttachment } from './attachments'
import type { SubagentSnapshot } from './subagents'

export type { AgentContentPart } from './attachments'
export type AgentSteerPayload = string | { id?: string; text: string; contentParts?: AgentContentPart[] }

export type AgentApprovalKind = 'command' | 'file' | 'network' | 'mcp' | 'mcp_connection' | 'scheduled_task'

export type SummaryTrigger = 'context' | 'history' | 'forced' | 'background'
export type CompactionUsage = Partial<Record<SummaryTrigger | 'requests' | 'beforeTokens' | 'afterTokens' |
  'applied' | 'local' | 'blockedCount' | 'blockedTokens', number>>

export interface AgentUsage {
  /** Sum of reported usage and only the missing portions estimated locally. */
  estimatedMissingTokens?: number
  reportedTokens?: number
  generationCounts?: Partial<Record<'primary' | 'fallback' | 'summary' | 'discarded', number>>
  summaryTokens?: number
  /** POST attempts by trigger and estimated context sizes, never additional billable tokens. */
  compaction?: CompactionUsage
  /** Estimated schema tokens across all responses, included in totalTokens when reported by the provider. */
  cumulativeSchemaTokens?: number
  /** Subset of totalTokens attributable to descendants. Never add it again. */
  childTokens?: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Prompt tokens served from provider KV/prompt cache when reported. */
  cachedTokens?: number
  /** Reasoning/thinking tokens reported by provider when available. */
  reasoningTokens?: number
  /** Cached prompt ratio (0..1) computed from cachedTokens / promptTokens. */
  cacheHitRate?: number
  /** Serialized tool-schema overhead estimate for the active run. */
  toolSchemaTokens?: number
  /** False when at least one provider response did not report usage. */
  complete?: boolean
  /** True when at least one usage value was estimated from serialized text length. */
  estimated?: boolean
  /** Estimation rule used when exact provider usage was unavailable. */
  estimateMethod?: string
}

export interface AgentContextStatus {
  modelId?: string
  estimatedTokens: number
  promptTokens?: number
  cachedTokens?: number
  cacheHitRate?: number
  toolSchemaTokens?: number
  backgroundCompaction?: 'idle' | 'running' | 'ready'
  limit: number
  compacted: boolean
}

export type AgentRunReason = 'completed' | 'incomplete' | 'cancelled' | 'error' | 'no_progress' | 'limit_rounds' | 'limit_tokens' | 'limit_time'
export type AgentVerificationStatus = 'verified' | 'unverified' | 'failed'
export type AgentTaskOutcome = 'answered' | 'verified' | 'unverified'
/** Relative cwd identifies the intended workload. scopeHash identifies the
 * exact inputs observed before launching it. */
export interface CheckSpec {
  id: string
  kind: 'test' | 'lint' | 'typecheck' | 'build' | 'check'
  argv: string[]
  cwd: string
  scope: 'workspace' | 'package'
  revision: number
  expected: 'exit_code_0'
}
export interface AgentVerificationIssue {
  code: string
  criterionId?: string
  command?: string
  cwd?: string
  processPassed?: boolean
  detail: string
}
export interface AgentRunCheck {
  toolName: string
  command?: string
  commandCwd?: string
  checkSpec?: CheckSpec
  passed: boolean
  result: string
  criterionId?: string
  criterionRevision?: number
  scopeHash?: string
  sourceCallId?: string
  stale?: boolean
  staleReason?: string
}
export interface AgentRunSummary {
  reason: AgentRunReason
  rounds: number
  usage: AgentUsage
  elapsedMs: number
  checks: AgentRunCheck[]
  filesTouched?: string[]
  verificationStatus: AgentVerificationStatus
  verificationIssues?: AgentVerificationIssue[]
  taskOutcome?: AgentTaskOutcome
  unverifiedCriteria: string[]
  message?: string
}

export type AssistantPhase = 'commentary' | 'partial_answer' | 'final_answer'
export interface StagePublication {
  itemId: string
  roundId: string
  stageId?: string
  stepId?: string
  revision?: number
  delivery: 'published' | 'duplicate' | 'cancelled' | 'rejected'
  outcome: 'reported' | 'failed' | 'pending'
  relatedActionIds: string[]
  attachmentRefs?: string[]
}

export interface AgentHistoryMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content: string | AgentContentPart[] | null
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
  reasoning_content?: string
  isProgressUpdate?: boolean
  phase?: AssistantPhase
  itemId?: string
  roundId?: string
  publication?: StagePublication
  tool_call_id?: string
  name?: string
}

export interface AgentToolProgress {
  message?: string
  elapsedSeconds?: number
  statusText?: string
  innerSteps?: unknown[]
  [key: string]: unknown
}

export type QuestionItem = { question: string; options: string[] }
export type QuestionRequest = QuestionItem | { questions: QuestionItem[] }
export type QuestionAnswer = string | string[] | null

export interface PlanStep {
  step: string
  status: 'pending' | 'in_progress' | 'completed'
}

export type AgentEvent =
  | { type: 'native_queue'; queue: import('./native').NativeQueue | null; requestId?: string }
  | { type: 'subagent_update'; agent: SubagentSnapshot; requestId?: string }
  | { type: 'uncensored_mode_prompt'; promptId: string; sessionId: string; requestId: string }
  | { type: 'uncensored_mode_enabled'; requestId?: string }
  | ({ type: 'context_status'; requestId?: string } & AgentContextStatus)
  | { type: 'tool_baseline'; callId: string; content: string; requestId?: string }
  | { type: 'approval_cancelled'; approvalId: string; requestId?: string }
  | { type: 'approval_request'; approvalId: string; command: string; kind?: AgentApprovalKind; target?: string; cwd?: string; details?: string; trustFolder?: string; serverId?: string; toolId?: string; toolName?: string; rememberKey?: string; rememberLabel?: string; requestId?: string }
  | ({ type: 'question_request'; questionId: string; requestId?: string } & QuestionRequest)
  | { type: 'history'; messages: AgentHistoryMessage[]; requestId?: string }
  | { type: 'plan_progress'; plan: import('./agentPlan').PlanStep[]; planTotals?: import('./agentPlan').PlanTotals; planRevision?: number; requestId?: string }
  | { type: 'reminder_schedule'; taskId: string; runAt?: number; requestId?: string }
  | { type: 'steer_applied'; content: string; id?: string; requestId?: string }
  | { type: 'assistant_commentary'; content: string; roundId?: string; requestId?: string; itemId?: string }
  | { type: 'answer_committed'; roundId: string; content: string; requestId?: string; itemId?: string }
  | { type: 'token'; content: string; roundId?: string; requestId?: string }
  | { type: 'reasoning'; content: string; roundId?: string; requestId?: string }
  | { type: 'round_end'; roundId: string; hasToolCalls: boolean; requestId?: string; discardDraft?: boolean }
  | { type: 'operation_wait'; summary: boolean; requestId?: string }
  | { type: 'round_retry'; waitingForFunds?: boolean; rateLimited?: boolean; roundId: string; attempt: number; maxAttempts: number; delayMs: number; requestId?: string }
  | {
      type: 'tool_start'
      callId: string
      toolName: string
      args: Record<string, unknown>
      displayLabel?: string
      displayTarget?: string
      stageId?: string
      roundId?: string
      requestId?: string
    }
  | {
      type: 'tool_call_stream'
      callId: string
      toolName?: string
      argsDelta?: string
      argsBuffer?: string
      targetPath?: string
      previewContent?: string
      additions?: number
      deletions?: number
      roundId?: string
      requestId?: string
    }
  | ({
      type: 'tool_progress'
      callId: string
      message?: string
      executionStarted?: boolean
      elapsedSeconds?: number
      statusText?: string
      innerSteps?: unknown[]
      data?: unknown
      stageId?: string
      requestId?: string
    })
  | {
      type: 'tool_result'
      callId: string
      result: string
      error?: boolean
      data?: unknown
      stageId?: string
      requestId?: string
    }
  | {
      type: 'stage_start'
      eventId?: string
      itemId?: string
      stageId: string
      message: string
      attachments?: ChatAttachment[]
      roundId?: string
      requestId?: string
    }
  | {
      type: 'stage_rewrite'
      eventId?: string
      itemId?: string
      stageId: string
      message?: string
      state: 'working' | 'done'
      attachments?: ChatAttachment[]
      roundId?: string
      requestId?: string
    }
  | {
      type: 'assistant_attachments'
      eventId?: string
      itemId?: string
      attachments: ChatAttachment[]
      roundId?: string
      requestId?: string
    }
  | {
      type: 'assistant_message'
      eventId?: string
      itemId?: string
      message?: string
      attachments?: ChatAttachment[]
      roundId?: string
      requestId?: string
    }
  | { type: 'run_summary'; summary: AgentRunSummary; requestId?: string }
  | { type: 'plan_update'; plan: PlanStep[]; explanation?: string; requestId?: string }
  | { type: 'done'; usage?: AgentUsage; requestId?: string; pendingSteers?: number }
  | { type: 'error'; message: string; requestId?: string; topUp?: 'wallet' | 'subscription'; pendingOperation?: boolean; fundingPaused?:boolean }
