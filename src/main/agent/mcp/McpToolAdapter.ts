import type { McpTrustPolicy } from '../../../shared/mcp'
import type {
  McpCallToolResult,
  McpRuntimeService,
  McpRuntimeToolDescriptor
} from '../../services/mcp/McpRuntimeService'
import type { McpTrustStore } from '../../services/mcp/McpTrustStore'
import { OutputTruncator } from '../core/OutputTruncator'
import {
  ToolBase,
  type ToolApprovalRequest,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult
} from '../core/ToolBase'
import type { Blackboard } from '../core/Blackboard'
import {
  buildMcpToolDescription,
  computeMcpToolFingerprint,
  sanitizeMcpInputSchema
} from './McpSchemaSanitizer'

const MAX_INLINE_IMAGES = 4
const MAX_IMAGE_BASE64_LEN = 4_000_000
const PRIORITY_TARGET_KEYS = ['path', 'url', 'uri', 'libraryName', 'libraryId', 'context7CompatibleLibraryID', 'repo', 'repository', 'owner', 'query', 'id', 'issue', 'title', 'name']

export interface McpToolAdapterDeps {
  descriptor: McpRuntimeToolDescriptor
  qualifiedName: string
  serverTrustPolicy: () => McpTrustPolicy
  runtime: Pick<McpRuntimeService, 'callTool'>
  trustStore?: Pick<McpTrustStore, 'isTrusted'>
}

function extractPrimaryTarget(args: Record<string, unknown>): string | undefined {
  for (const key of PRIORITY_TARGET_KEYS) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      const cleaned = val.trim().replace(/\s+/g, ' ')
      return cleaned.length > 52 ? `${cleaned.slice(0, 51)}…` : cleaned
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
      return String(val)
    }
  }
  for (const val of Object.values(args)) {
    if (typeof val === 'string' && val.trim()) {
      const cleaned = val.trim().replace(/\s+/g, ' ')
      return cleaned.length > 52 ? `${cleaned.slice(0, 51)}…` : cleaned
    }
  }
  return undefined
}

function formatCallOutput(result: McpCallToolResult): {
  text: string
  images: string[]
} {
  const parts: string[] = []
  const images: string[] = []

  for (const item of result.content) {
    if (item.type === 'text' && item.text) {
      parts.push(item.text)
    } else if (item.type === 'image' && item.data && item.mimeType) {
      if (images.length < MAX_INLINE_IMAGES && item.data.length <= MAX_IMAGE_BASE64_LEN) {
        images.push(`data:${item.mimeType};base64,${item.data}`)
      }
      parts.push(`[Image: ${item.mimeType}]`)
    } else if (item.type === 'audio' && item.mimeType) {
      parts.push(`[Audio: ${item.mimeType}]`)
    } else if (item.type === 'resource' && item.resource) {
      const header = item.resource.uri ? `[Resource: ${item.resource.uri}]` : '[Resource]'
      if (item.resource.text) {
        parts.push(`${header}\n${item.resource.text}`)
      } else {
        parts.push(`${header} (${item.resource.mimeType || 'binary'})`)
      }
    } else if (item.type === 'resource_link' && item.uri) {
      const title = item.name ? `${item.name} — ` : ''
      const desc = item.description ? `\n${item.description}` : ''
      parts.push(`[Link: ${title}${item.uri}]${desc}`)
    }
  }

  if (result.structuredContent && parts.length === 0) {
    parts.push(JSON.stringify(result.structuredContent, null, 2))
  }

  const rawText = parts.join('\n\n').trim() || (result.isError ? 'Инструмент MCP завершился с ошибкой без текста.' : 'Выполнено (пустой ответ).')
  return { text: OutputTruncator.truncate(rawText), images }
}

/**
 * ToolBase adapter wrapping an individual remote MCP tool for dynamic activation.
 */
export class McpToolAdapter extends ToolBase {
  readonly descriptor: McpRuntimeToolDescriptor
  readonly qualifiedName: string
  readonly sanitizedSchema: Record<string, unknown>
  readonly fingerprint: string
  private readonly toolDescription: string
  private readonly deps: McpToolAdapterDeps

  constructor(deps: McpToolAdapterDeps) {
    super()
    this.deps = deps
    this.descriptor = deps.descriptor
    this.qualifiedName = deps.qualifiedName
    this.sanitizedSchema = sanitizeMcpInputSchema(deps.descriptor.inputSchema)
    this.toolDescription = buildMcpToolDescription(deps.descriptor)
    this.fingerprint = computeMcpToolFingerprint(
      deps.descriptor.serverId,
      deps.descriptor.name,
      deps.descriptor.description,
      this.sanitizedSchema,
      deps.descriptor.annotations
    )
  }

  get name(): string {
    return this.qualifiedName
  }

  get description(): string {
    return this.toolDescription
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {}
  }

  getInputSchema(): Record<string, unknown> {
    return this.sanitizedSchema
  }

  validate(argumentsJson: string): string | null {
    let parsed: unknown = {}
    if (argumentsJson && argumentsJson.trim()) {
      try {
        parsed = JSON.parse(argumentsJson)
      } catch (err) {
        return `Ошибка: некорректный JSON аргументов (${err instanceof Error ? err.message : String(err)}).`
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return 'Ошибка: аргументы инструмента MCP должны быть JSON-объектом.'
      }
    }
    const required = Array.isArray(this.sanitizedSchema.required)
      ? this.sanitizedSchema.required.filter((k): k is string => typeof k === 'string')
      : []
    const obj = parsed as Record<string, unknown>
    const missing = required.filter((key) => obj[key] === undefined)
    if (missing.length > 0) {
      return `Ошибка параметров ${this.name}: отсутствуют обязательные поля (${missing.join(', ')}).`
    }
    return null
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const toolLabel = this.descriptor.title || this.descriptor.name
    const label = toolLabel.toLowerCase().includes(this.descriptor.serverName.toLowerCase())
      ? toolLabel
      : `${this.descriptor.serverName} · ${toolLabel}`
    const targetName = extractPrimaryTarget(args)
    return targetName ? { label, targetName } : { label }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    const isReadOnly = this.isDeclaredReadOnly()
    return {
      domain: 'meta',
      mutates: !isReadOnly,
      parallelSafe: isReadOnly,
      cacheable: false,
      modifiesFiles: false,
      skipApproval: this.isAutoTrusted()
    }
  }

  getApprovalRequest(args: Record<string, unknown>): ToolApprovalRequest | undefined {
    if (this.isAutoTrusted()) return undefined

    const serializedArgs = Object.keys(args).length > 0 ? JSON.stringify(args) : '{}'
    const compactArgs = serializedArgs.length > 260 ? `${serializedArgs.slice(0, 257)}…` : serializedArgs
    return {
      kind: 'mcp',
      approvalPolicy: 'always',
      command: `${this.descriptor.serverName} · ${this.descriptor.name}`,
      target: extractPrimaryTarget(args) || this.descriptor.name,
      details: `${this.descriptor.description || this.descriptor.name}\nАргументы: ${compactArgs}`,
      serverId: this.descriptor.serverId,
      toolId: this.qualifiedName,
      toolName: this.descriptor.name,
      rememberKey: this.fingerprint,
      rememberLabel: 'Запомнить инструмент'
    }
  }

  async execute(
    argumentsJson: string,
    _blackboard: Blackboard,
    abortSignal?: AbortSignal
  ): Promise<ToolResult> {
    let parsedArgs: Record<string, unknown> = {}
    if (argumentsJson && argumentsJson.trim()) {
      let raw: unknown
      try {
        raw = JSON.parse(argumentsJson)
      } catch (error) {
        return {
          formattedContent: `Ошибка аргументов для ${this.name}: ${error instanceof Error ? error.message : String(error)}`,
          error: true
        }
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {
          formattedContent: `Ошибка аргументов для ${this.name}: ожидается JSON-объект.`,
          error: true
        }
      }
      parsedArgs = raw as Record<string, unknown>
    }

    const retryOnDisconnect = Boolean(
      this.descriptor.annotations?.idempotentHint === true || this.isDeclaredReadOnly()
    )
    const callResult = await this.deps.runtime.callTool(
      this.descriptor.serverId,
      this.descriptor.name,
      parsedArgs,
      { signal: abortSignal, retryOnDisconnect }
    )
    const { text, images } = formatCallOutput(callResult)

    return {
      formattedContent: text,
      ...(images.length > 0 ? { images } : {}),
      data: {
        toolIcon: 'plugins',
        serverId: this.descriptor.serverId,
        serverName: this.descriptor.serverName,
        remoteTool: this.descriptor.name
      },
      ...(callResult.isError ? { error: true } : { success: true })
    }
  }

  private isDeclaredReadOnly(): boolean {
    return (
      this.descriptor.annotations?.readOnlyHint === true &&
      this.descriptor.annotations?.destructiveHint !== true
    )
  }

  private isAutoTrusted(): boolean {
    const policy = this.deps.serverTrustPolicy()
    if (policy === 'trust') return true
    if (policy === 'read_only_auto' && this.isDeclaredReadOnly()) return true
    return Boolean(
      this.deps.trustStore?.isTrusted(
        this.descriptor.serverId,
        this.descriptor.name,
        this.fingerprint
      )
    )
  }
}
