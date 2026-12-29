import type { McpTrustPolicy } from '../../../shared/mcp'
import type {
  McpRuntimeService,
  McpRuntimeToolDescriptor
} from '../../services/mcp/McpRuntimeService'
import type { McpTrustStore } from '../../services/mcp/McpTrustStore'
import type { Blackboard } from '../core/Blackboard'
import {
  ToolBase,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult
} from '../core/ToolBase'
import {
  allocateMcpToolName,
  computeMcpToolFingerprint,
  extractSchemaPropertyKeys,
  sanitizeMcpInputSchema
} from './McpSchemaSanitizer'
import { McpToolAdapter } from './McpToolAdapter'

const DEFAULT_MATCH_LIMIT = 5
const MAX_MATCH_LIMIT = 5
const MAX_ACTIVE = 15

export interface McpToolSearchToolDeps {
  runtime: Pick<McpRuntimeService, 'listAllEnabledTools' | 'callTool'>
  getTrustPolicy: (serverId: string) => McpTrustPolicy
  trustStore?: Pick<McpTrustStore, 'isTrusted'>
  reservedNames?: Set<string>
}

interface ScoredTool {
  descriptor: McpRuntimeToolDescriptor
  score: number
}

function tokenizeQueryText(input: string): string[] {
  const lower = input.toLowerCase().trim()
  if (!lower) return []
  const rawTokens = lower.split(/[^a-z0-9а-яё_-]+/i).filter(Boolean)
  const expanded = new Set<string>()
  for (const tok of rawTokens) {
    expanded.add(tok)
    for (const part of tok.split(/[_-]+/)) {
      if (part.length >= 2) expanded.add(part)
    }
  }
  return [...expanded]
}

function scoreToolCandidate(
  tool: McpRuntimeToolDescriptor,
  queryLower: string,
  queryTokens: string[]
): number {
  if (!queryLower || queryLower === '*') return 1

  const nameLower = tool.name.toLowerCase()
  const titleLower = (tool.title || '').toLowerCase()
  const serverNameLower = tool.serverName.toLowerCase()
  const serverIdLower = tool.serverId.toLowerCase()
  const descLower = tool.description.toLowerCase()
  const propKeys = extractSchemaPropertyKeys(tool.inputSchema).map((k) => k.toLowerCase())

  let score = 0
  if (nameLower === queryLower) score += 24
  else if (nameLower.includes(queryLower)) score += 12
  if (titleLower && titleLower.includes(queryLower)) score += 8
  if (`${serverNameLower} ${nameLower}`.includes(queryLower)) score += 6

  const nameTokens = new Set(tokenizeQueryText(nameLower))
  const titleTokens = new Set(tokenizeQueryText(titleLower))
  const serverTokens = new Set([...tokenizeQueryText(serverNameLower), ...tokenizeQueryText(serverIdLower)])
  const descTokens = new Set(tokenizeQueryText(descLower))
  const propTokens = new Set(propKeys.flatMap((key) => tokenizeQueryText(key)))

  for (const qt of queryTokens) {
    if (nameTokens.has(qt)) score += 4.5
    else if (nameLower.includes(qt)) score += 2.2

    if (titleTokens.has(qt)) score += 3.0
    if (serverTokens.has(qt)) score += 2.5
    if (propTokens.has(qt)) score += 2.0
    else if (propKeys.some((k) => k.includes(qt))) score += 1.0

    if (descTokens.has(qt)) score += 1.2
    else if (descLower.includes(qt)) score += 0.5
  }

  return score
}

function summarizeParams(schema: Record<string, unknown>): string {
  const props = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
    ? Object.keys(schema.properties as Record<string, unknown>)
    : []
  if (props.length === 0) return 'без параметров'
  const requiredSet = new Set(
    Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []
  )
  const listed = props.slice(0, 6).map((p) => (requiredSet.has(p) ? `${p}*` : p))
  if (props.length > 6) listed.push(`+${props.length - 6}`)
  return listed.join(', ')
}

/**
 * Lazy MCP tool discovery meta-tool. Searches enabled servers on demand,
 * scores matches, and activates at most 5 McpToolAdapter definitions per search.
 */
export class McpToolSearchTool extends ToolBase {
  private readonly activatedAdapters = new Map<string, McpToolAdapter>()
  private readonly usedNames: Set<string>

  constructor(private readonly deps: McpToolSearchToolDeps) {
    super()
    this.usedNames = new Set(deps.reservedNames ? [...deps.reservedNames] : [])
    this.usedNames.add(this.name)
  }

  get name(): string {
    return 'tool_search'
  }

  get description(): string {
    return 'Ленивый поиск и подключение инструментов из включённых MCP-серверов по запросу. Вызывай перед обращением к MCP, чтобы активировать до 5 подходящих инструментов на следующем шаге.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      query: {
        type: 'string',
        description: 'Ключевые слова или задача (например: "github issue", "linear search", "*" для обзора сервера)',
        required: true
      },
      server: {
        type: 'string',
        description: 'Необязательный фильтр по имени или ID MCP-сервера'
      },
      limit: {
        type: 'number',
        description: 'Максимум инструментов для подключения (1–5, по умолчанию 5)',
        minimum: 1,
        maximum: MAX_MATCH_LIMIT
      },
      force_refresh: {
        type: 'boolean',
        description: 'Обновить кэш списка инструментов у MCP-серверов'
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'meta',
      mutates: false,
      parallelSafe: false,
      cacheable: false,
      skipApproval: true
    }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    const server = typeof args.server === 'string' ? args.server.trim() : ''
    const targetName = query || server
    return targetName
      ? { label: 'Поиск MCP-инструментов', targetName: targetName.slice(0, 48) }
      : { label: 'Поиск MCP-инструментов' }
  }

  validate(argumentsJson: string): string | null {
    if (!argumentsJson || !argumentsJson.trim()) {
      return 'Укажите query (например: "*" или ключевые слова).'
    }
    try {
      const parsed = JSON.parse(argumentsJson)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return 'Аргументы tool_search должны быть JSON-объектом.'
      }
      const query = (parsed as { query?: unknown }).query
      const server = (parsed as { server?: unknown }).server
      if ((typeof query !== 'string' || !query.trim()) && (typeof server !== 'string' || !server.trim())) {
        return 'Укажите query или server для поиска MCP-инструментов.'
      }
      return null
    } catch {
      return 'Некорректный JSON аргументов tool_search.'
    }
  }

  async execute(
    argumentsJson: string,
    blackboard: Blackboard,
    abortSignal?: AbortSignal
  ): Promise<ToolResult> {
    const args = JSON.parse(argumentsJson) as {
      query?: string
      server?: string
      limit?: number
      force_refresh?: boolean
    }

    const parentTools = blackboard.getArtifact<ToolBase[]>('parentAgentTools')
    if (Array.isArray(parentTools)) {
      for (const tool of parentTools) {
        this.usedNames.add(tool.name)
      }
    }

    const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.round(args.limit)
      : DEFAULT_MATCH_LIMIT
    const limit = Math.max(1, Math.min(MAX_MATCH_LIMIT, rawLimit))
    const queryLower = (args.query || '').trim().toLowerCase()
    const serverFilter = (args.server || '').trim().toLowerCase()

    const { tools, errors } = await this.deps.runtime.listAllEnabledTools({
      forceRefresh: args.force_refresh === true,
      signal: abortSignal
    })

    const filtered = serverFilter
      ? tools.filter(
          (t) =>
            t.serverId.toLowerCase() === serverFilter ||
            t.serverName.toLowerCase().includes(serverFilter) ||
            t.serverId.toLowerCase().includes(serverFilter)
        )
      : tools

    const queryTokens = tokenizeQueryText(queryLower)
    const scored: ScoredTool[] = filtered
      .map((descriptor) => ({
        descriptor,
        score: scoreToolCandidate(descriptor, queryLower, queryTokens)
      }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score
        const sCmp = a.descriptor.serverName.localeCompare(b.descriptor.serverName)
        return sCmp !== 0 ? sCmp : a.descriptor.name.localeCompare(b.descriptor.name)
      })

    const selected = scored.filter(item => item.score > 0)
    const allowed = blackboard.getArtifact<(tool: ToolBase) => boolean>('canExposeTool') ?? (() => true)
    const registerTools = blackboard.getArtifact<(newTools: ToolBase[]) => void>('registerTools')
    const unregister = blackboard.getArtifact<(oldTools: ToolBase[]) => void>('unregisterTools')
    const drop = (key: string) => {
      const old = this.activatedAdapters.get(key)
      if (!old) return
      unregister?.([old])
      this.activatedAdapters.delete(key)
      this.usedNames.delete(old.name)
    }
    const enabled = new Set(tools.map(t => t.serverId + '\0' + t.name))
    for (const [key, active] of this.activatedAdapters) {
      if (!allowed(active) || !enabled.has(key)) drop(key)
    }
    const newlyRegistered: McpToolAdapter[] = []
    const activeEntries: McpToolAdapter[] = []

    for (const item of selected) {
      if (activeEntries.length >= limit || !registerTools) break
      const desc = item.descriptor
      const cacheKey = `${desc.serverId}\0${desc.name}`
      const existing = this.activatedAdapters.get(cacheKey)
      const sanitizedSchema = sanitizeMcpInputSchema(desc.inputSchema)
      const nextFingerprint = computeMcpToolFingerprint(
        desc.serverId,
        desc.name,
        desc.description,
        sanitizedSchema,
        desc.annotations
      )

      if (existing && existing.fingerprint === nextFingerprint) {
        this.activatedAdapters.delete(cacheKey)
        this.activatedAdapters.set(cacheKey, existing)
        activeEntries.push(existing)
        continue
      }

      const qualifiedName = existing?.qualifiedName ?? allocateMcpToolName(desc.serverId, desc.name, this.usedNames)
      const adapter = new McpToolAdapter({
        descriptor: desc,
        qualifiedName,
        serverTrustPolicy: () => this.deps.getTrustPolicy(desc.serverId),
        runtime: this.deps.runtime,
        trustStore: this.deps.trustStore
      })
      if (!allowed(adapter)) {
        if (existing) drop(cacheKey)
        else this.usedNames.delete(qualifiedName)
        continue
      }
      this.activatedAdapters.delete(cacheKey)
      if (this.activatedAdapters.size >= MAX_ACTIVE) drop(this.activatedAdapters.keys().next().value!)
      this.activatedAdapters.set(cacheKey, adapter)
      newlyRegistered.push(adapter)
      activeEntries.push(adapter)
    }

    if (newlyRegistered.length > 0 && registerTools) {
      registerTools(newlyRegistered)
    }

    const lines: string[] = []
    if (activeEntries.length === 0) {
      lines.push(
        serverFilter
          ? `Подходящих MCP-инструментов для сервера "${args.server}" не найдено.`
          : 'Нет подходящих инструментов с текущими правами. Для обзора используйте query="*".'
      )
    } else {
      lines.push(`Доступные MCP-инструменты (${activeEntries.length}, готовы к вызову со следующего шага):`)
      for (const adapter of activeEntries) {
        const roTag = adapter.descriptor.annotations?.readOnlyHint === true
          && adapter.descriptor.annotations?.destructiveHint !== true
          ? 'только чтение'
          : 'действие'
        const descLine = adapter.descriptor.description.replace(/\s+/g, ' ').trim() || adapter.descriptor.name
        const params = summarizeParams(adapter.sanitizedSchema)
        lines.push(`- \`${adapter.name}\` [${adapter.descriptor.serverName} · ${roTag}] — ${descLine}. Параметры: ${params}`)
      }
    }

    if (errors.length > 0) {
      lines.push('')
      lines.push('Ошибки подключения к отдельным серверам:')
      for (const err of errors) {
        lines.push(`- ${err.serverName}: ${err.error}`)
      }
    }

    const distinctServers = new Set(activeEntries.map((a) => a.descriptor.serverId)).size
    return {
      formattedContent: lines.join('\n'),
      displayContent: activeEntries.length > 0
        ? `Подключено MCP-инструментов: ${activeEntries.length} (серверов: ${distinctServers})`
        : 'Подходящие MCP-инструменты не найдены',
      data: {
        toolIcon: 'search',
        matchedCount: activeEntries.length,
        newlyRegistered: newlyRegistered.length,
        serverCount: distinctServers
      },
      success: true
    }
  }
}
