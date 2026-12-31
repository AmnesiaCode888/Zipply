import type { AttachmentResolutionMap } from '../../core/AttachmentResolver'
import type { AgentTaskState } from '../../core/Blackboard'
import type { AnthropicContentBlock, ResponsesOutputItem } from '../../core/ContextCompactor'
import type { JournalToolStart, JournalToolResult, RunJournalCheckpoint } from '../../core/RunJournal'
import type { AgentSteerPayload, QuestionAnswer, QuestionRequest } from '../../../../shared/agentEvents'
import type { ApiPresetId } from '../../../../shared/apiPresets'
import type { AuthMode } from '../../../../shared/auth'
import type { ApiMode } from '../../../../shared/provider'
import type { TerminalShellPreference } from '../../../../shared/terminal'
import type { SandboxPolicyConfigLike } from '../../../../shared/sandbox'

export interface ChatConfig extends SandboxPolicyConfigLike {
  harnessExperiments?: import('../../core/HarnessExperiments').HarnessExperiments
  beforeGeneration?: (phase: 'admission' | 'dispatch', outputLimit?: number) => void
  /** Internal run-wide cap on summary requests, independent of user-facing rounds. */
  summaryGenerationLimit?: number
  onDiscardedGeneration?: (response: ChatResponse) => void
  authMode?: AuthMode
  /** Set only by ProviderSettings from the signed-in account's catalog. */
  native?: {
    id: string
    maxOutput: number
    tools: boolean
    allowFlex: boolean
    tier: 'priority' | 'flex'
  }
  onNativeQueue?: (queue: import('../../../../shared/native').NativeQueue | null) => void
  cacheAccount?: string
  turnRecovery?: boolean
  currentAccount?: () => boolean
  cancelTurn?: (account:string, key:string) => void
  restoredTurn?: ChatResponse
  restoredBatch?: import('../../core/RunJournal').PendingBatch
  billing?: { id: string; source: 'plan' | 'balance' | `overage:${string}` }
  training?: import('../../../services/Training').Recorder
  trainingWorker?: string
  onFundingPause?: (payload:string, full?:string) => Promise<void>
  trackOperation?: (id: string | null) => Promise<void>
  beforeOperationRecovery?: () => Promise<void>
  onOperationPending?: (summary: boolean) => void
  backgroundRequest?: boolean
  recoverSummary?: boolean
  compactionSummaries?: Record<string, string>
  compactionChunkTokens?: number
  compactionHistoryLength?: number
  /** Unauthenticated transport for the Zipply Worker's public /health endpoint. */
  healthTransport?: typeof fetch
  presetId?: ApiPresetId
  baseUrl?: string
  apiKey?: string
  model?: string
  fastModel?: string
  voiceModel?: string
  uncensoredMode?: boolean
  /** User-authored text before attachment metadata is added to history. */
  latestUserText?: string
  askUser?: (request: QuestionRequest) => Promise<QuestionAnswer>
  temperature?: number
  maxTokens?: number
  contextLength?: number
  stream?: boolean
  reasoningEffort?: string
  /** Optional model-specific reasoning payload override for OpenAI-compatible endpoints. */
  reasoningAdapter?: 'openai' | 'openrouter' | 'deepseek' | 'zai' | 'vllm' | 'none'
  /** Skip stream_options.include_usage when an endpoint rejects it. */
  disableStreamUsage?: boolean
  /** Optional fallback model used once per round on content_filter. */
  fallbackModel?: string
  /** Toggle automatic secret redaction in terminal tool output (default true). */
  redactTerminalSecrets?: boolean
  /** File editing mode: hybrid (default), pure hashline anchors, or string replace only. */
  editMode?: 'hybrid' | 'hashline' | 'string'
  /** Enable sandboxed batch script tool (code_exec). */
  enableCodeMode?: boolean
  requestTransport?: typeof fetch
  maxAttempts?: number
  retryBaseDelayMs?: number
  /** A user-facing turn needs text or a tool call even if reasoning was received. */
  requireVisibleOutput?: boolean
  tavilyKey?: string
  systemPrompt?: string
  userPromptPath?: string
  onUserPromptUpdated?: () => void
  workspacePath?: string
  trustedFolders?: string[]
  terminalShell?: TerminalShellPreference
  taskState?: AgentTaskState
  attachmentMeta?: AttachmentResolutionMap
  consumeSteers?: () => AgentSteerPayload[]
  subscribeSteer?: (listener: () => void) => () => void
  consumeAgentMessages?: () => string[]
  beforeTeamFinal?: () => Promise<string | undefined>
  hasRunningTeam?: () => boolean
  closeTeam?: () => Promise<void>
  onFinalizing?: (finalizing: boolean) => void
  resumeContext?: string
  resumePartialText?: string
  resumeHasAppliedMutation?: boolean
  /** Confirmed files relative to the resumed workspace, with slash separators. */
  resumeMutatedPaths?: string[]
  onRunCheckpoint?: (checkpoint: RunJournalCheckpoint) => Promise<void>
  onMutationStart?: (call: JournalToolStart, checkpoint?: RunJournalCheckpoint) => Promise<string | undefined>
  onMutationResult?: (result: JournalToolResult, checkpoint?: RunJournalCheckpoint) => Promise<void>
  runLimits?: { rounds?: number; tokens?: number; timeMs?: number }
  apiMode?: ApiMode
  promptCacheKey?: string
  mcpServersSummary?: string
  onModelError?: () => void
  [key: string]: unknown
}

export interface ToolCallChunk {
  id: string
  name: string
  argumentsJson: string
  streamId?: string
}

export interface ChatResponseUsage {
  hasPrompt?: boolean
  hasCompletion?: boolean
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedTokens?: number
  cacheCreationTokens?: number
  reasoningTokens?: number
  complete?: boolean
}

export type ChatResponseStatus = 'completed' | 'incomplete' | 'truncated_stream'

export interface ChatResponse {
  /** Ordered public Responses items. Native reasoning and signatures stay in the provider adapter. */
  messageItems?: Array<{
    type: 'message'
    itemId: string
    phase?: import('../../../../shared/agentEvents').AssistantPhase
    text: string
    index: number
    complete: boolean
  }>
  toolProtocolError?: string
  content: string
  reasoningContent: string
  toolCalls: ToolCallChunk[]
  responsesOutput?: readonly ResponsesOutputItem[]
  anthropicBlocks?: readonly AnthropicContentBlock[]
  usage?: ChatResponseUsage
  status: ChatResponseStatus
  finishReason?: string
  incompleteReason?: string
}

export interface OpenAiToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown> & {
      type: 'object'
      properties: Record<string, unknown>
      required?: string[]
    }
  }
}

export function normalizeUsage(usage: any): ChatResponseUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined
  const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
  const hasPrompt = isCount(usage.prompt_tokens) || isCount(usage.input_tokens)
  const hasCompletion = isCount(usage.completion_tokens) || isCount(usage.output_tokens)
  const promptTokens = isCount(usage.prompt_tokens)
    ? usage.prompt_tokens
    : isCount(usage.input_tokens) ? usage.input_tokens : 0
  const completionTokens = isCount(usage.completion_tokens)
    ? usage.completion_tokens
    : isCount(usage.output_tokens) ? usage.output_tokens : 0
  const totalTokens = isCount(usage.total_tokens) ? usage.total_tokens : 0
  const cachedTokens = isCount(usage.prompt_tokens_details?.cached_tokens)
    ? usage.prompt_tokens_details.cached_tokens
    : isCount(usage.input_tokens_details?.cached_tokens)
      ? usage.input_tokens_details.cached_tokens
      : isCount(usage.prompt_cache_hit_tokens)
        ? usage.prompt_cache_hit_tokens
        : isCount(usage.cache_read_input_tokens)
          ? usage.cache_read_input_tokens
          : undefined
  const cacheCreationTokens = isCount(usage.cache_creation_input_tokens)
    ? usage.cache_creation_input_tokens
    : undefined
  const reasoningTokens = isCount(usage.completion_tokens_details?.reasoning_tokens)
    ? usage.completion_tokens_details.reasoning_tokens
    : isCount(usage.output_tokens_details?.reasoning_tokens)
      ? usage.output_tokens_details.reasoning_tokens
      : undefined
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(!isCount(usage.total_tokens) ? { hasPrompt, hasCompletion } : {}),
    complete: hasPrompt && hasCompletion && isCount(usage.total_tokens)
  }
}

export function usesResponsesApi(config?: ChatConfig): boolean {
  return config?.apiMode === 'responses' || /\/responses\/*$/.test(config?.baseUrl || '')
}

export function usesAnthropicApi(config?: ChatConfig): boolean {
  return config?.apiMode === 'anthropic_messages' || /\/messages\/*$/.test(config?.baseUrl || '')
}
