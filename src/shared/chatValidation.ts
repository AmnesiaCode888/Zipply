import { isAgentPlan, isPlanTotals } from './agentPlan'
import type { PersistedChatSession } from './chatSession'
import { isAgentProfileId } from './agentProfiles'
import type { AgentContextStatus } from './agentEvents'
import { isChatAttachment, isLegacyChatAttachment, isUserMessageSegment } from './attachments'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalType(value: unknown, type: 'string' | 'boolean' | 'number'): boolean {
  return value === undefined || (typeof value === type && (type !== 'number' || Number.isFinite(value)))
}

export function isAgentContextStatus(value: unknown): value is AgentContextStatus {
  const isTokenCount = (count: unknown): count is number => typeof count === 'number' && Number.isFinite(count) && count >= 0
  return isRecord(value) && optionalType(value.modelId, 'string') && isTokenCount(value.estimatedTokens) &&
    (value.promptTokens === undefined || isTokenCount(value.promptTokens)) &&
    isTokenCount(value.limit) && value.limit > 0 && typeof value.compacted === 'boolean'
}

function hasUniqueIds(values: unknown[], validate: (value: unknown) => boolean): boolean {
  const ids = new Set<string>()
  return values.every((value) => {
    if (!isRecord(value) || typeof value.id !== 'string' || !value.id || ids.has(value.id) || !validate(value)) return false
    ids.add(value.id)
    return true
  })
}

function isProcessResult(value: unknown): boolean {
  if (value === undefined) return true
  if (Array.isArray(value)) return value.every(item => isRecord(item) && ['id', 'status', 'command', 'cwd'].every(key => typeof item[key] === 'string'))
  return isRecord(value) && typeof value.id === 'string' && typeof value.status === 'string' &&
    optionalType(value.output, 'string') && optionalType(value.truncated, 'boolean') &&
    (value.exitCode === null || optionalType(value.exitCode, 'number')) &&
    (value.signal === null || optionalType(value.signal, 'string'))
}

function isTool(value: unknown): boolean {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.label !== 'string' ||
    !['file_edit', 'terminal', 'file_read', 'search', 'thinking', 'folder'].includes(String(value.type))) return false
  if (value.icon !== undefined && (typeof value.icon !== 'string' || !['plan', 'branch', 'code', 'plugins'].includes(value.icon))) return false
  if (!['terminalSessionId', 'targetName', 'baseline', 'streamTarget', 'content', 'activity', 'toolName', 'analysisDetail'].every((key) => optionalType(value[key], 'string')) ||
    (value.imagePaths !== undefined && (!Array.isArray(value.imagePaths) || !value.imagePaths.every(path => typeof path === 'string' && path.length > 0))) ||
    !isProcessResult(value.processResult) ||
    (value.filePaths !== undefined && (!Array.isArray(value.filePaths) || !value.filePaths.every((path) => typeof path === 'string'))) ||
    (value.patchFiles !== undefined && (!Array.isArray(value.patchFiles) || !value.patchFiles.every((file) => isRecord(file) && typeof file.path === 'string' && typeof file.action === 'string' && typeof file.diff === 'string'))) ||
    !optionalType(value.defaultExpanded, 'boolean') ||
    (value.status !== undefined && !['running', 'completed', 'error'].includes(String(value.status)))) return false
  return value.diff === undefined || (isRecord(value.diff) && optionalType(value.diff.added, 'number') && optionalType(value.diff.removed, 'number'))
}

function isAgentUsage(value: unknown): boolean {
  const isCount = (count: unknown): boolean => typeof count === 'number' && Number.isFinite(count) && count >= 0
  return isRecord(value) &&
    isCount(value.promptTokens) &&
    isCount(value.completionTokens) &&
    isCount(value.totalTokens) &&
    ['reportedTokens', 'estimatedMissingTokens', 'summaryTokens', 'toolSchemaTokens', 'cumulativeSchemaTokens', 'childTokens']
      .every(key => value[key] === undefined || isCount(value[key])) &&
    (value.generationCounts === undefined || (isRecord(value.generationCounts) &&
      Object.entries(value.generationCounts).every(([key, n]) =>
        ['primary', 'fallback', 'summary', 'discarded'].includes(key) && isCount(n)))) &&
    (value.compaction === undefined || (isRecord(value.compaction) &&
      Object.entries(value.compaction).every(([key, n]) =>
        ['requests', 'context', 'history', 'forced', 'background', 'beforeTokens', 'afterTokens',
          'applied', 'local', 'blockedCount', 'blockedTokens'].includes(key) && isCount(n)))) &&
    (value.cachedTokens === undefined || isCount(value.cachedTokens)) &&
    optionalType(value.complete, 'boolean') &&
    optionalType(value.estimated, 'boolean') &&
    optionalType(value.estimateMethod, 'string')
}

function isSubagentMailboxMessage(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.fromId === 'string' && typeof value.fromName === 'string' &&
    typeof value.toId === 'string' && typeof value.toName === 'string' &&
    typeof value.content === 'string' &&
    typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) &&
    typeof value.delivered === 'boolean' &&
    optionalType(value.deliveredAt, 'number')
}

function isBlock(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (!optionalType(value.roundId, 'string') || !optionalType(value.isActivity, 'boolean') ||
    !optionalType(value.autoStage, 'boolean') || (value.plan !== undefined && !isAgentPlan(value.plan)) ||
    (value.planTotals !== undefined && (!value.plan || !isPlanTotals(value.planTotals, value.plan)))) return false
  if (value.type === 'subagent') {
    const a = value.agent
    return isRecord(a) && typeof a.id === 'string' && typeof a.name === 'string' && typeof a.task === 'string' &&
      optionalType(a.parentId, 'string') && optionalType(a.rootRunId, 'string') &&
      (a.depth === undefined || (typeof a.depth === 'number' && Number.isInteger(a.depth) && a.depth >= 1)) &&
      optionalType(a.roleLabel, 'string') && optionalType(a.currentActivity, 'string') &&
      (a.constraints === undefined || (Array.isArray(a.constraints) && a.constraints.every(item => typeof item === 'string'))) &&
      ['explorer', 'reviewer'].includes(String(a.role)) &&
      ['queued', 'running', 'waiting_reply', 'completed', 'failed', 'cancelled', 'interrupted'].includes(String(a.status)) &&
      typeof a.color === 'number' && Number.isInteger(a.color) && a.color >= 0 && a.color < 6 &&
      optionalType(a.result, 'string') &&
      (a.elapsedMs === undefined || (typeof a.elapsedMs === 'number' && Number.isFinite(a.elapsedMs) && a.elapsedMs >= 0)) &&
      (a.rounds === undefined || (typeof a.rounds === 'number' && Number.isInteger(a.rounds) && a.rounds >= 0)) &&
      optionalType(a.createdAt, 'number') && optionalType(a.updatedAt, 'number') &&
      (a.usage === undefined || isAgentUsage(a.usage)) &&
      (a.messages === undefined || (Array.isArray(a.messages) && a.messages.length <= 200 && hasUniqueIds(a.messages, isSubagentMailboxMessage))) &&
      Array.isArray(a.activities) && a.activities.length <= 250 && a.activities.every(item => isRecord(item) && typeof item.id === 'string' && typeof item.text === 'string' &&
        optionalType(item.toolName, 'string') && optionalType(item.label, 'string') && optionalType(item.target, 'string') &&
        optionalType(item.toolIcon, 'string') && optionalType(item.detail, 'string') && optionalType(item.createdAt, 'number') &&
        ['tool', 'message', 'result'].includes(String(item.kind)) && (item.status === undefined || ['running', 'completed', 'error'].includes(String(item.status))))
  }
  if (value.type === 'tool') return isTool(value.tool)
  return (value.type === 'text' || value.type === 'thinking') && typeof value.content === 'string' &&
    optionalType(value.isStreaming, 'boolean') && optionalType(value.durationSec, 'number') && optionalType(value.startedAt, 'number') &&
    (value.attachments === undefined || (Array.isArray(value.attachments) && value.attachments.every((item: unknown) =>
      isChatAttachment(item) || isLegacyChatAttachment(item))))
}

function isHistoryMessage(value: unknown): boolean {
  if (!isRecord(value) || !['system', 'developer', 'user', 'assistant', 'tool'].includes(String(value.role))) return false
  const contentValid = value.content === null || typeof value.content === 'string' ||
    (Array.isArray(value.content) && value.content.every((part: unknown) => isRecord(part) && typeof part.type === 'string' &&
      optionalType(part.text, 'string') && (part.image_url === undefined || (isRecord(part.image_url) && typeof part.image_url.url === 'string'))))
  return contentValid && ['reasoning_content', 'tool_call_id', 'name'].every((key) => optionalType(value[key], 'string')) &&
    (value.tool_calls === undefined || (Array.isArray(value.tool_calls) && value.tool_calls.every((call: unknown) =>
      isRecord(call) && typeof call.id === 'string' && typeof call.type === 'string' && isRecord(call.function) &&
      typeof call.function.name === 'string' && typeof call.function.arguments === 'string')))
}

function isMessage(value: unknown): boolean {
  if (!isRecord(value) || (value.role !== 'user' && value.role !== 'assistant') ||
    !optionalType(value.content, 'string') || !optionalType(value.isStreaming, 'boolean') ||
    !optionalType(value.activeFileToolId, 'string') || !optionalType(value.planMode, 'boolean') ||
    !optionalType(value.checkpointId, 'string') ||
    (value.historyLength !== undefined && (typeof value.historyLength !== 'number' || !Number.isInteger(value.historyLength) || value.historyLength < 0))) return false
  return (value.contextStatus === undefined || isAgentContextStatus(value.contextStatus)) &&
    (value.pollVotes === undefined || (Array.isArray(value.pollVotes) && value.pollVotes.every(vote =>
      vote === null || (typeof vote === 'number' && Number.isInteger(vote) && vote >= 0 && vote <= 7)))) &&
    (value.blocks === undefined || (Array.isArray(value.blocks) && hasUniqueIds(value.blocks, isBlock))) &&
    (value.tools === undefined || (Array.isArray(value.tools) && hasUniqueIds(value.tools, isTool))) &&
    (value.agentHistory === undefined || (Array.isArray(value.agentHistory) && value.agentHistory.every(isHistoryMessage))) &&
    (value.attachments === undefined || (Array.isArray(value.attachments) && value.attachments.every((item: unknown) =>
      isChatAttachment(item) || isLegacyChatAttachment(item)))) &&
    (value.segments === undefined || (Array.isArray(value.segments) && value.segments.every(isUserMessageSegment)))
}

export function isValidChatSessions(parsed: unknown): boolean {
  const ids = new Set<string>()
  return Array.isArray(parsed) && parsed.length > 0 && parsed.every((session: unknown) => {
    if (!isRecord(session) || typeof session.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(session.id) || ids.has(session.id) ||
      typeof session.title !== 'string' || typeof session.createdAt !== 'number' || !Number.isFinite(session.createdAt) ||
      typeof session.updatedAt !== 'number' || !Number.isFinite(session.updatedAt) || !optionalType(session.folderPath, 'string') ||
      !optionalType(session.uncensoredMode, 'boolean') ||
      (session.contextStatus !== undefined && !isAgentContextStatus(session.contextStatus)) ||
      (session.agentId !== undefined && !isAgentProfileId(session.agentId)) ||
      !Array.isArray(session.messages) || !hasUniqueIds(session.messages, isMessage)) return false
    ids.add(session.id)
    return true
  })
}


export function normalizeChatSession(value: unknown): PersistedChatSession | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !Array.isArray(value.messages)) return
  const { folderPath, contextStatus, agentId, uncensoredMode, ...rest } = value
  const session = {
    ...rest,
    title: typeof value.title === 'string' && value.title.trim() ? value.title : 'Новый чат',
    createdAt: typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? value.createdAt : 0,
    updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
    ...(typeof folderPath === 'string' ? { folderPath } : {}),
    ...(isAgentContextStatus(contextStatus) ? { contextStatus } : {}),
    ...(isAgentProfileId(agentId) ? { agentId } : {}),
    ...(typeof uncensoredMode === 'boolean' ? { uncensoredMode } : {})
  }
  return isValidChatSessions([session]) ? session as PersistedChatSession : undefined
}
