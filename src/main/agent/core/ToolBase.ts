import type { Blackboard } from './Blackboard'
import type { AgentApprovalKind } from '../../../shared/agentEvents'

export type ToolDomain = 'read' | 'edit' | 'shell' | 'analysis' | 'web' | 'agent' | 'meta'

export interface ToolParameterDef {
  type: string
  description?: string
  required?: boolean
  enum?: string[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  items?: Record<string, unknown>
  properties?: Record<string, ToolParameterDef>
  default?: unknown
}

export interface ToolResult {
  formattedContent: string
  /** Optional concise renderer-only text; model output remains formattedContent. */
  displayContent?: string
  data?: unknown
  error?: boolean | string
  success?: boolean
  noTruncate?: boolean
  images?: string[]
  /** Internal versions of the bytes that produced this result, never sent to the model. */
  readVersions?: Array<{ path: string; sha256: string; size: number }>
}

export interface ToolExecutionPolicy {
  domain?: ToolDomain
  mutates: boolean
  parallelSafe: boolean
  cacheable: boolean
  /** False for tools with external side effects that do not modify workspace files. */
  modifiesFiles?: boolean
  skipApproval?: boolean
  /** True for control tools whose lifecycle renders directly as stage UI rather than action rows. */
  hideFromActivity?: boolean
}

export interface ToolApprovalRequest {
  kind: AgentApprovalKind
  approvalPolicy?: 'always' | 'respect_access_mode'
  command: string
  target?: string
  cwd?: string
  details?: string
  trustFolder?: string
  serverId?: string
  toolId?: string
  toolName?: string
  rememberKey?: string
  rememberLabel?: string
}

export interface ToolDisplayInfo {
  label: string
  targetName?: string
}

export interface ToolTargetRef {
  path: string
  isFile?: boolean
  isMutation?: boolean
}

export type ProgressCallback = (progress: {
  message?: string
  elapsedSeconds?: number
  statusText?: string
  [key: string]: unknown
}) => void

/**
 * ToolBase — capability-oriented base class for Zipply V2 tools.
 */
export abstract class ToolBase {
  abstract get name(): string
  abstract get description(): string

  getInputSchema?(): Record<string, unknown> | undefined
  getReadOnlyDefinition?(): { description: string; parameters: Record<string, ToolParameterDef> }
  getPlanningDefinition?(): { description: string; parameters: Record<string, ToolParameterDef> }
  getDefinitionForMode?(mode: 'hybrid' | 'hashline' | 'string'): { description: string; parameters: Record<string, ToolParameterDef> }

  get parameters(): Record<string, ToolParameterDef> {
    return {}
  }

  getExecutionPolicy(_args: Record<string, unknown> = {}): ToolExecutionPolicy {
    return { mutates: false, parallelSafe: true, cacheable: true }
  }

  getTargetPaths?(_args: Record<string, unknown>): ToolTargetRef[]

  getCommandSpec?(_args: Record<string, unknown>): { command: string; cwd?: string } | undefined

  getApprovalRequest?(_args: Record<string, unknown>): ToolApprovalRequest | undefined

  getDisplayInfo?(_args: Record<string, unknown>): ToolDisplayInfo | undefined

  abstract execute(
    argumentsJson: string,
    blackboard: Blackboard,
    abortSignal?: AbortSignal,
    onProgress?: ProgressCallback
  ): Promise<ToolResult>

  validate(_argumentsJson: string): string | null {
    return null
  }

  /** Attach structured recovery details without running a rejected call. */
  validationFailure?(raw: string, board: Blackboard, reason: string): ToolResult
}
