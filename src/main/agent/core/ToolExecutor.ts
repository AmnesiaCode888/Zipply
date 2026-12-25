import { createHash } from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import { AgentBase } from './AgentBase'
import { Blackboard } from './Blackboard'
import { ContextCompactor, type OpenAiMessage } from './ContextCompactor'
import { AttachmentResolver } from './AttachmentResolver'
import { OutputTruncator } from './OutputTruncator'
import { ToolExecutionPolicy, ToolResult, ToolBase, ToolParameterDef, ToolApprovalRequest } from './ToolBase'
import type { OpenAiToolDefinition } from '../services/ChatService'
import type { AgentEvent } from '../../../shared/agentEvents'
import { requiresConfirmation, classifyCommand, isPathWithinFolder } from './CommandPolicy'
import { canonicalPath } from '../../services/pathUtils'
import { resolveWorkspacePath, inspectWorkspacePath, isPersonalPromptTarget } from './agentWorkspacePath'
import { executionArgumentKey } from './toolArguments'
import { extractToolTargetPaths } from './ToolPathExtractor'
import { resolveSandboxPolicy, type SandboxPolicy } from '../../../shared/sandbox'
import type { JournalToolStart, JournalToolResult } from './RunJournal'

interface ToolExecutionHooks {
  shouldYield: () => boolean
  onBeforeExecution?: (callId: string, toolName: string, args: Record<string, unknown>) => Promise<void>
  onMutationStart?: (call: JournalToolStart) => Promise<string | undefined>
  onMutationResult?: (result: JournalToolResult) => Promise<void>
  getPreExecutedResult?: (callId: string) => ToolResult | undefined
}

export interface FileVersionStamp {
  path: string
  mtimeMs: number
  size: number
  sha256?: string
}

async function captureFileVersions(paths: readonly string[]): Promise<FileVersionStamp[]> {
  const unique = Array.from(new Set(paths.filter(Boolean)))
  const stamps: FileVersionStamp[] = []
  for (const absPath of unique) {
    try {
      const stat = await fs.stat(absPath)
      let sha256: string | undefined
      if (stat.isFile() && stat.size <= 2_000_000) {
        const bytes = await fs.readFile(absPath)
        sha256 = createHash('sha256').update(bytes).digest('hex')
      }
      stamps.push({ path: absPath, mtimeMs: stat.mtimeMs, size: stat.size, ...(sha256 ? { sha256 } : {}) })
    } catch {
      stamps.push({ path: absPath, mtimeMs: -1, size: -1 })
    }
  }
  return stamps
}

async function areFileVersionsFresh(stamps?: readonly FileVersionStamp[]): Promise<boolean> {
  if (!stamps || stamps.length === 0) return true
  for (const stamp of stamps) {
    try {
      const stat = await fs.stat(stamp.path)
      if (stat.mtimeMs !== stamp.mtimeMs || stat.size !== stamp.size) return false
      if (stamp.sha256) {
        const bytes = await fs.readFile(stamp.path)
        const liveSha = createHash('sha256').update(bytes).digest('hex')
        if (liveSha !== stamp.sha256) return false
      }
    } catch {
      if (stamp.mtimeMs !== -1 || stamp.size !== -1) return false
    }
  }
  return true
}

function createScopedBlackboard(board: Blackboard, configOverride: Record<string, unknown>): Blackboard {
  const scoped = Object.create(board) as Blackboard
  scoped.getArtifact = <T = unknown>(key: string): T | undefined => {
    if (key === 'config') return configOverride as T
    return board.getArtifact<T>(key)
  }
  scoped.setArtifact = (key: string, value: unknown, notify?: boolean): void => {
    board.setArtifact(key, value, notify)
  }
  return scoped
}

const FILE_APPROVAL_TITLES: Record<string, string> = {
  write_file: 'Запись файла',
  edit_file: 'Правка файла',
  delete_file: 'Удаление файла',
  move_file: 'Перенос файла',
  read_file: 'Чтение файла',
  list_dir: 'Просмотр папки',
  find_files: 'Поиск файлов',
  grep_files: 'Поиск по файлам'
}

function countTextLines(text: string): number {
  return text ? text.split(/\r\n|\r|\n/).length : 0
}

function formatCompactFilePath(actualTarget: string, workspaceRoot: string, external: boolean): string {
  if (external || !actualTarget || !path.isAbsolute(actualTarget)) return actualTarget
  const rel = path.relative(workspaceRoot, actualTarget)
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return actualTarget
  return rel
}

function buildCompactToolApprovalDetails(
  toolName: string,
  parsedArgs: Record<string, unknown>,
  external: boolean
): string | undefined {
  const parts: string[] = []
  if (external) parts.push('За пределами рабочей папки')

  if (toolName === 'write_file' && typeof parsedArgs.content === 'string') {
    parts.push(`${countTextLines(parsedArgs.content)} стр. · ${parsedArgs.content.length} симв.`)
  } else if (toolName === 'edit_file') {
    if (Array.isArray(parsedArgs.edits)) {
      parts.push(`Пакет правок: ${parsedArgs.edits.length}`)
    } else if (Array.isArray(parsedArgs.anchor_edits)) {
      parts.push(`Якорных правок: ${parsedArgs.anchor_edits.length}`)
    } else if (typeof parsedArgs.old_string === 'string' || typeof parsedArgs.new_string === 'string') {
      const removed = typeof parsedArgs.old_string === 'string' ? countTextLines(parsedArgs.old_string) : 0
      const added = typeof parsedArgs.new_string === 'string' ? countTextLines(parsedArgs.new_string) : 0
      parts.push(`Замена фрагмента: −${removed} / +${added} стр.`)
    }
  } else if (toolName === 'move_file') {
    const dest = typeof parsedArgs.destination === 'string' ? parsedArgs.destination.trim() : ''
    if (dest) parts.push(`Назначение: ${dest}`)
    if (parsedArgs.overwrite === true) parts.push('С перезаписью')
  } else if (toolName === 'read_file') {
    const offset = typeof parsedArgs.offset === 'number' ? parsedArgs.offset : undefined
    const limit = typeof parsedArgs.limit === 'number' ? parsedArgs.limit : undefined
    if (offset !== undefined || limit !== undefined) {
      parts.push(`Строки: от ${offset ?? 1}${limit !== undefined ? `, лимит ${limit}` : ''}`)
    }
  } else {
    const skippedKeys = new Set([
      'path', 'filePath', 'file_path', 'filepath', 'filename',
      'content', 'old_string', 'new_string', 'edits', 'anchor_edits', 'activity'
    ])
    const scalarPairs: string[] = []
    for (const [key, value] of Object.entries(parsedArgs)) {
      if (skippedKeys.has(key) || value === undefined || value === null || value === '') continue
      const formatted = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : JSON.stringify(value)
      if (!formatted) continue
      const clipped = formatted.length > 80 ? `${formatted.slice(0, 77)}…` : formatted
      scalarPairs.push(`${key}: ${clipped}`)
      if (scalarPairs.length >= 3) break
    }
    if (scalarPairs.length > 0) parts.push(scalarPairs.join(' · '))
  }

  if (parts.length === 0) return undefined
  const summary = parts.join(' · ')
  return summary.length > 220 ? `${summary.slice(0, 217)}…` : summary
}

export interface AgentToolCall {
  id: string
  name: string
  argumentsJson: string
}

export interface CachedToolResult {
  resultStr: string
  isError: boolean
  data?: unknown
  images?: string[]
  fileVersions?: FileVersionStamp[]
}

const DEFAULT_POLICY: ToolExecutionPolicy = {
  mutates: false,
  parallelSafe: true,
  cacheable: true
}

function isWithinDirectory(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function isAllowedExternalRead(blackboard: Blackboard, actualPath: string, mutates: boolean, domain?: string): boolean {
  if (mutates || domain !== 'read') return false
  const allowedPaths = blackboard.getArtifact('allowedExternalReadPaths') as Set<string> | undefined
  if (allowedPaths?.has(actualPath)) return true
  const allowedRoots = blackboard.getArtifact('allowedExternalReadRoots') as Set<string> | undefined
  if (!allowedRoots?.size) return false
  for (const root of allowedRoots) {
    if (isWithinDirectory(root, actualPath)) return true
  }
  return false
}

function getTrustedFolders(blackboard: Blackboard, config?: { trustedFolders?: unknown }): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const pushFolder = (raw: unknown): void => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (!trimmed) return
    const resolved = path.resolve(trimmed)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!seen.has(key)) {
      seen.add(key)
      result.push(resolved)
    }
  }
  if (Array.isArray(config?.trustedFolders)) {
    for (const item of config.trustedFolders) pushFolder(item)
  }
  const boardTrusted = blackboard.getArtifact('trustedFolders')
  if (boardTrusted instanceof Set || Array.isArray(boardTrusted)) {
    for (const item of boardTrusted) pushFolder(item)
  }
  return result
}

function isTrustedExternalPath(trustedFolders: readonly string[], actualPath: string): boolean {
  return trustedFolders.some((folder) => isPathWithinFolder(folder, actualPath))
}

async function resolveTrustFolder(targetPath: string, workspaceRoot: string): Promise<string | undefined> {
  if (!targetPath || !targetPath.trim()) return undefined
  const resolved = path.resolve(targetPath)
  const stat = await fs.stat(resolved).catch(() => null)
  const candidate = stat?.isDirectory() ? resolved : path.dirname(resolved)
  if (!candidate || path.dirname(candidate) === candidate) return undefined
  if (isPathWithinFolder(workspaceRoot, candidate)) return undefined
  return candidate
}

function isAllowedPersonalPromptTool(blackboard: Blackboard, actualPath: string, toolName: string): boolean {
  if (toolName !== 'read_file' && toolName !== 'edit_file' && toolName !== 'write_file') return false
  return isPersonalPromptTarget(blackboard, actualPath)
}

function modelToolContent(content: string, error: boolean, data?: unknown): string {
  const fields = data as { errorCode?: unknown; exitCode?: unknown; status?: unknown; partial?: unknown; truncated?: unknown } | undefined
  const metadata: Record<string, boolean | number | string> = {}
  if (error) {
    metadata.error = true
    if (typeof fields?.errorCode === 'string' && /^[a-z0-9_-]{1,64}$/i.test(fields.errorCode)) metadata.errorCode = fields.errorCode
    if (typeof fields?.exitCode === 'number' && Number.isInteger(fields.exitCode)) metadata.exitCode = fields.exitCode
    if (typeof fields?.status === 'string' && /^[a-z0-9_-]{1,32}$/i.test(fields.status)) metadata.status = fields.status
  }
  if (fields?.partial === true) metadata.partial = true
  if (fields?.truncated === true) metadata.truncated = true
  return Object.keys(metadata).length ? `${content}\n\n[tool_result ${JSON.stringify(metadata)}]` : content
}

export class ToolExecutor {
  static safeEmit(onEvent: (evt: AgentEvent) => void, evt: AgentEvent): void {
    try {
      onEvent(evt)
    } catch {
      // UI listeners must never crash agent loop
    }
  }

  static getPolicy(agent: AgentBase, toolName: string, args: Record<string, unknown> = {}): ToolExecutionPolicy {
    const handler = agent.getHandler(toolName)
    if (!handler) return DEFAULT_POLICY
    return handler.getExecutionPolicy(args)
  }

  static buildToolDefs(
    agent: AgentBase,
    extraTools: ToolBase[] = [],
    readOnly = false,
    options?: { editMode?: 'hybrid' | 'hashline' | 'string' }
  ): OpenAiToolDefinition[] {
    const allTools = [...agent.getTools(), ...extraTools].filter((tool) => !readOnly || tool.getReadOnlyDefinition || !tool.getExecutionPolicy().mutates)
    const serializeSchemaProperties = (props: Record<string, ToolParameterDef> | undefined): Record<string, unknown> => {
      const result: Record<string, unknown> = {}
      if (!props) return result
      // Preserve tool-declared property order (e.g. path before content) while keeping
      // output deterministic across turns for KV-cache stability.
      for (const key of Object.keys(props)) {
        const param = props[key]
        const propDef: Record<string, unknown> = {
          type: param.type,
          ...(param.description ? { description: param.description } : {})
        }
        if (param.enum) propDef.enum = param.enum
        for (const boundKey of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
          const value = param[boundKey]
          if (typeof value === 'number') propDef[boundKey] = value
        }
        if (param.items) propDef.items = param.items
        if (param.properties) propDef.properties = serializeSchemaProperties(param.properties)
        if (param.default !== undefined) propDef.default = param.default
        result[key] = propDef
      }
      return result
    }

    return allTools.map((tool) => {
      const baseDef = readOnly ? tool.getReadOnlyDefinition?.() ?? tool : tool
      const modeDef = options?.editMode && tool.getDefinitionForMode
        ? tool.getDefinitionForMode(options.editMode)
        : undefined
      const definition = modeDef ?? baseDef
      const paramEntries = Object.entries(definition.parameters || {}) as Array<[string, ToolParameterDef]>
      const properties = serializeSchemaProperties(definition.parameters)
      const required = paramEntries
        .filter(([, param]) => Boolean(param.required))
        .map(([key]) => key)
        .sort()

      return {
        type: 'function' as const,
        function: {
          name: tool.name,
          description: definition.description,
          parameters: (tool.getInputSchema?.() ?? {
            type: 'object' as const,
            properties,
            required: required.length > 0 ? required : undefined
          }) as OpenAiToolDefinition['function']['parameters']
        }
      }
    })
  }

  static async executeCalls(
    agent: AgentBase,
    toolCalls: AgentToolCall[],
    messages: OpenAiMessage[],
    blackboard: Blackboard,
    onEvent: (evt: AgentEvent) => void,
    abortSignal?: AbortSignal,
    resultCache: Map<string, CachedToolResult> = new Map(),
    hooks?: ToolExecutionHooks
  ): Promise<boolean> {
    // Approval dialogs and mutations are barriers. Results are appended in
    // provider order even when independent reads finish out of order.
    const start = messages.length
    const stop = (): boolean => {
      const superseded = !abortSignal?.aborted && hooks?.shouldYield()
      const completed = messages.slice(start)
      const byId = new Map(completed.map(message => [message.tool_call_id, message]))
      const ordered: OpenAiMessage[] = []
      for (const call of toolCalls) {
        let message = byId.get(call.id)
        if (!message) {
          const result = superseded
            ? 'Вызов заменён поправкой пользователя до исполнения.'
            : 'Вызов отменён до исполнения.'
          message = { role: 'tool', tool_call_id: call.id, name: call.name, content: result }
          this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result, error: true, ...(superseded ? { data: { supersededBySteer: true } } : {}) })
        }
        ordered.push(message)
      }
      messages.splice(start, messages.length - start, ...ordered)
      return false
    }
    const images: string[] = []
    let index = 0
    while (index < toolCalls.length) {
      if (abortSignal?.aborted || hooks?.shouldYield()) return stop()
      const group: AgentToolCall[] = []
      while (index < toolCalls.length && group.length < 8) {
        const call = toolCalls[index]
        const tool = agent.getHandler(call.name)
        let args: Record<string, unknown>
        try {
          if (!call.argumentsJson || !call.argumentsJson.trim()) break
          const parsed: unknown = JSON.parse(call.argumentsJson)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) break
          args = parsed as Record<string, unknown>
        } catch { break }
        if (!tool) break
        const policy = tool.getExecutionPolicy(args)
        if (policy.mutates || !policy.parallelSafe) break
        // External reads/commands or dangerous checks may open confirmation dialogs, which must be serial.
        const isCmd = policy.domain === 'shell'
        const declaredTargets = tool.getTargetPaths?.(args)
        const paths: unknown[] = declaredTargets?.length
          ? declaredTargets.map(t => t.path)
          : policy.domain === 'read' || policy.domain === 'analysis'
            ? [args.path || '.']
            : isCmd
              ? [tool.getCommandSpec?.(args)?.cwd || args.cwd || args.workdir || '.']
              : []
        let external = false
        for (const target of paths) {
          if (typeof target !== 'string') { external = true; break }
          try {
            const inspected = await inspectWorkspacePath(blackboard, target)
            const trusted = getTrustedFolders(blackboard, blackboard.getArtifact('config') as { trustedFolders?: unknown } | undefined)
            if (inspected.external && !isTrustedExternalPath(trusted, inspected.actualPath) && !isAllowedExternalRead(blackboard, inspected.actualPath, policy.mutates, policy.domain) && !isAllowedPersonalPromptTool(blackboard, inspected.actualPath, call.name)) {
              external = true; break
            }
          }
          catch { external = true; break }
        }
        if (!external && isCmd) {
          const spec = tool.getCommandSpec?.(args)
          const rawCmd = spec?.command ?? (args.command || args.cmd || '')
          const cmdText = Array.isArray(rawCmd) ? rawCmd.join(' ') : String(rawCmd)
          const wsRoot = resolveWorkspacePath(blackboard, '.').absPath
          const trusted = getTrustedFolders(blackboard, blackboard.getArtifact('config') as { trustedFolders?: unknown } | undefined)
          const assessment = classifyCommand(cmdText, wsRoot, trusted)
          if (assessment.requiresConfirmation || (assessment.externalPaths && assessment.externalPaths.length > 0)) {
            external = true
          }
        }
        if (external) break
        group.push(call); index++
      }
      if (abortSignal?.aborted || hooks?.shouldYield()) return stop()
      if (!group.length) {
        if (!await this.executeSequential(agent, [toolCalls[index++]], messages, blackboard, onEvent, abortSignal, resultCache, images, hooks)) return stop()
        continue
      }
      const results = await Promise.all(group.map(async call => {
        const localMessages: OpenAiMessage[] = []
        const localImages: string[] = []
        const completed = await this.executeSequential(agent, [call], localMessages, blackboard, onEvent, abortSignal, resultCache, localImages, hooks)
        return { completed, localMessages, localImages }
      }))
      for (const result of results) { messages.push(...result.localMessages); images.push(...result.localImages) }
      if (results.some(result => !result.completed)) return stop()
    }
    if (abortSignal?.aborted) return stop()
    if (images.length) {
      const content = images.flatMap((imagePath) => AttachmentResolver.isGeneratedImageRef(imagePath)
        ? [{ type: 'image_url', image_url: { url: imagePath } }]
        : [
            { type: 'text', text: `Изображение из результата инструмента: ${imagePath}` },
            { type: 'image_url', image_url: { url: `zipply-workspace:${encodeURIComponent(imagePath)}` } }
          ])
      messages.push({ role: 'user', name: ContextCompactor.TOOL_ATTACHMENTS_NAME, content })
    }
    return true
  }

  private static async executeSequential(
    agent: AgentBase,
    toolCalls: AgentToolCall[],
    messages: OpenAiMessage[],
    blackboard: Blackboard,
    onEvent: (evt: AgentEvent) => void,
    abortSignal?: AbortSignal,
    resultCache: Map<string, CachedToolResult> = new Map(),
    images: string[] = [],
    hooks?: ToolExecutionHooks
  ): Promise<boolean> {
    for (const call of toolCalls) {
      if (abortSignal?.aborted || hooks?.shouldYield()) return false

      const tool = agent.getHandler(call.name)
      let parsedArgs: Record<string, unknown> = {}
      let invalidArgs = false
      try {
        if (!call.argumentsJson || !call.argumentsJson.trim()) {
          invalidArgs = true
        } else {
          const parsed: unknown = JSON.parse(call.argumentsJson)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalidArgs = true
          else parsedArgs = parsed as Record<string, unknown>
        }
      } catch {
        invalidArgs = true
      }

      const displayInfo = tool?.getDisplayInfo?.(parsedArgs)
      this.safeEmit(onEvent, {
        type: 'tool_start',
        callId: call.id,
        toolName: call.name,
        args: parsedArgs,
        ...(displayInfo ? { displayLabel: displayInfo.label, displayTarget: displayInfo.targetName } : {})
      })

      if (invalidArgs) {
        const result = 'Ошибка: аргументы инструмента должны быть JSON-объектом.'
        messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: result })
        this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result, error: true })
        continue
      }

      const accessConfig = blackboard.getArtifact('config') as { accessMode?: string } | undefined
      if (tool && (blackboard.getArtifact('planMode') || accessConfig?.accessMode === 'read-only') && tool.getExecutionPolicy(parsedArgs).mutates) {
        const result = blackboard.getArtifact('planMode')
          ? 'Ошибка: инструмент недоступен в режиме планирования.'
          : 'Ошибка: инструмент недоступен в режиме только для чтения.'
        messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: result })
        this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result, error: true })
        continue
      }

      if (!tool) {
        const errResult = `Ошибка: инструмент '${call.name}' не найден.`
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.name,
          content: errResult
        })
        this.safeEmit(onEvent, {
          type: 'tool_result',
          callId: call.id,
          result: errResult,
          error: true
        })
        continue
      }

      const executionArguments = executionArgumentKey(call.argumentsJson)
      let valErr = tool.validate(executionArguments)
      if (valErr) {
        if (tool.name === 'read_file' && typeof parsedArgs.path !== 'string' && !Array.isArray(parsedArgs.paths)) {
          const readHashes = blackboard.getArtifact('readFileHashes') as Map<string, string> | undefined
          const lastReadPath = readHashes && readHashes.size > 0 ? Array.from(readHashes.keys()).at(-1) : undefined
          if (lastReadPath) {
            const cfg = blackboard.getArtifact('config') as { workspacePath?: string } | undefined
            const workspaceRoot = cfg?.workspacePath || '.'
            const rel = path.relative(workspaceRoot, lastReadPath).replace(/\\/g, '/')
            const hintPath = rel && !rel.startsWith('..') ? rel : lastReadPath
            valErr += ` Последний прочитанный файл: "${hintPath}" — укажите его в path.`
          }
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: tool.name,
          content: valErr
        })
        this.safeEmit(onEvent, {
          type: 'tool_result',
          callId: call.id,
          result: valErr,
          error: true
        })
        continue
      }

      const policy = this.getPolicy(agent, call.name, parsedArgs)
      const commandSpec = tool.getCommandSpec?.(parsedArgs)
      const rawCommand = commandSpec?.command ?? (parsedArgs.command || parsedArgs.cmd || '')
      const commandText = Array.isArray(rawCommand) ? rawCommand.join(' ') : String(rawCommand)
      const isCommand = policy.domain === 'shell'
      const config = blackboard.getArtifact('config') as {
        accessMode?: string
        planMode?: boolean
        sandbox?: Partial<SandboxPolicy>
        workspacePath?: string
        trustedFolders?: string[]
        confirmCommand?: (command: string) => Promise<boolean>
        confirmAction?: (action: ToolApprovalRequest) => Promise<boolean>
        onBeforeMutate?: (targets: string[]) => Promise<void>
        onUserPromptUpdated?: () => void
      } | undefined
      const workspaceRoot = resolveWorkspacePath(blackboard, '.').absPath
      const trustedFolders = getTrustedFolders(blackboard, config)
      const sandboxPolicy = resolveSandboxPolicy(
        { accessMode: config?.accessMode, planMode: config?.planMode ?? Boolean(blackboard.getArtifact('planMode')), sandbox: config?.sandbox },
        workspaceRoot
      )
      const commandAssessment = isCommand ? classifyCommand(commandText, workspaceRoot, trustedFolders) : undefined
      const isAllowedSpillRead = (actual: string): boolean => isAllowedExternalRead(blackboard, actual, policy.mutates, policy.domain)
      const declaredTargets = tool.getTargetPaths?.(parsedArgs)
      const isFileTool = policy.domain === 'read' || policy.domain === 'edit' || policy.domain === 'analysis'
      let external = false
      let isPersonalPrompt = false
      let actualTarget = String(declaredTargets?.[0]?.path || parsedArgs.path || parsedArgs.filePath || parsedArgs.file_path || parsedArgs.filepath || parsedArgs.filename || '.')
      let resolvedBatchTargets: string[] | undefined
      const rawCwd = commandSpec?.cwd
        ?? (typeof parsedArgs.cwd === 'string' && parsedArgs.cwd.trim()
          ? parsedArgs.cwd
          : typeof parsedArgs.workdir === 'string' && parsedArgs.workdir.trim()
            ? parsedArgs.workdir
            : '')
      if (config?.accessMode !== 'unrestricted' && isCommand && rawCwd) {
        try {
          const inspectedCwd = await inspectWorkspacePath(blackboard, rawCwd)
          external = inspectedCwd.external && !isTrustedExternalPath(trustedFolders, inspectedCwd.actualPath)
        } catch (err) {
          const result = `Ошибка проверки пути cwd: ${err instanceof Error ? err.message : String(err)}`
          messages.push({ role: 'tool', tool_call_id: call.id, name: tool.name, content: result })
          this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result, error: true }); continue
        }
      }
      if (config?.accessMode !== 'unrestricted' && isCommand && commandAssessment?.externalPaths?.length) {
        external = true
        actualTarget = commandAssessment.externalPaths[0]
      }
      if (declaredTargets && declaredTargets.length > 1) {
        resolvedBatchTargets = []
        let denied = false
        try {
          for (const entry of declaredTargets) {
            const inspected = await inspectWorkspacePath(blackboard, entry.path)
            if (config?.accessMode !== 'unrestricted' && inspected.external && !isTrustedExternalPath(trustedFolders, inspected.actualPath) && !isAllowedSpillRead(inspected.actualPath) && !isAllowedPersonalPromptTool(blackboard, inspected.actualPath, tool.name)) {
              const trustFolder = await resolveTrustFolder(inspected.actualPath, workspaceRoot)
              const action = {
                kind: 'file' as const,
                command: FILE_APPROVAL_TITLES[tool.name] || 'Чтение внешнего файла',
                target: inspected.actualPath,
                cwd: workspaceRoot,
                details: 'За пределами рабочей папки в пакетном запросе',
                ...(trustFolder ? { trustFolder } : {})
              }
              if (!config?.confirmAction || !await config.confirmAction(action) || abortSignal?.aborted) { denied = true; break }
            }
            resolvedBatchTargets.push(inspected.actualPath)
          }
        } catch (err) {
          const result = `Ошибка проверки пути: ${err instanceof Error ? err.message : String(err)}`
          messages.push({ role: 'tool', tool_call_id: call.id, name: tool.name, content: result })
          this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result, error: true }); continue
        }
        if (denied) {
          const result = 'Доступ к файлу отклонён пользователем или подтверждение недоступно.'
          messages.push({ role: 'tool', tool_call_id: call.id, name: tool.name, content: result })
          this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result, error: true }); continue
        }
      } else if (isFileTool) {
        try {
          const inspected = await inspectWorkspacePath(blackboard, actualTarget)
          actualTarget = inspected.actualPath
          isPersonalPrompt = isAllowedPersonalPromptTool(blackboard, inspected.actualPath, tool.name)
          external = config?.accessMode !== 'unrestricted' && inspected.external && !isTrustedExternalPath(trustedFolders, inspected.actualPath) && !isAllowedSpillRead(inspected.actualPath) && !isPersonalPrompt
        }
        catch (err) {
          const result = `Ошибка проверки пути: ${err instanceof Error ? err.message : String(err)}`
          messages.push({ role: 'tool', tool_call_id: call.id, name: tool.name, content: result })
          this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result, error: true }); continue
        }
      }
      const networkRequired = Boolean(isCommand && sandboxPolicy.network === 'off' && commandAssessment?.requiresNetwork)
      let execBoard: Blackboard = blackboard
      let askedEscalation = false
      const explicitApproval = tool.getApprovalRequest?.(parsedArgs)
      const requiresExplicitApproval = Boolean(explicitApproval && (
        explicitApproval.approvalPolicy !== 'respect_access_mode' || config?.accessMode !== 'unrestricted'
      ))
      if (requiresExplicitApproval || external || (!isPersonalPrompt && config?.accessMode === 'confirm' && policy.mutates && !policy.skipApproval) || (isCommand && config?.accessMode !== 'unrestricted' && ((commandAssessment?.requiresConfirmation ?? requiresConfirmation(commandText, workspaceRoot, trustedFolders)) || networkRequired))) {
        const isAnalysisMutate = policy.domain === 'analysis' && policy.mutates
        const kind: 'command' | 'file' | 'network' = networkRequired && !external
          ? 'network'
          : isCommand || isAnalysisMutate
            ? 'command'
            : 'file'
        const details = isAnalysisMutate
          ? 'Инструмент анализа может запускать фоновые процессы проекта.'
          : isCommand
            ? [commandAssessment?.reason, networkRequired ? commandAssessment?.networkReason : undefined].filter(Boolean).join(' ')
            : buildCompactToolApprovalDetails(tool.name, parsedArgs, external)
        const rawTarget = isFileTool ? actualTarget : isCommand && commandAssessment?.externalPaths?.length ? commandAssessment.externalPaths[0] : String(parsedArgs.path || tool.name)
        const target = isFileTool ? formatCompactFilePath(rawTarget, workspaceRoot, external) : rawTarget
        const trustFolder = !explicitApproval && external ? await resolveTrustFolder(rawTarget, workspaceRoot) : undefined
        const action: ToolApprovalRequest = explicitApproval ?? {
          kind,
          command: isAnalysisMutate
            ? `Анализ кода: ${String(parsedArgs.path || '')}`
            : isCommand
              ? commandText
              : FILE_APPROVAL_TITLES[tool.name] || tool.getDisplayInfo?.(parsedArgs)?.label || tool.name,
          target,
          cwd: resolveWorkspacePath(blackboard, isCommand ? String(rawCwd || '.') : '.').absPath,
          ...(details ? { details } : {}),
          ...(trustFolder ? { trustFolder } : {})
        }
        const approved = config?.confirmAction ? await config.confirmAction(action) : isCommand && config?.confirmCommand ? await config.confirmCommand(commandText) : false
        askedEscalation = true
        if (!approved || abortSignal?.aborted) {
          const result = 'Операция отклонена пользователем или подтверждение недоступно.'
          messages.push({ role: 'tool', tool_call_id: call.id, name: tool.name, content: result })
          this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result, error: true })
          continue
        }
        if (isCommand && (external || networkRequired)) {
          const escalatedSandbox: SandboxPolicy = {
            profile: external ? 'unrestricted' : sandboxPolicy.profile,
            network: networkRequired || external ? 'on' : sandboxPolicy.network,
            writableRoots: sandboxPolicy.writableRoots
          }
          execBoard = createScopedBlackboard(blackboard, { ...(config || {}), sandbox: escalatedSandbox })
        }
      }
      const cacheKey = policy.cacheable ? `${call.name}:${executionArgumentKey(call.argumentsJson)}` : null

      if (cacheKey && resultCache.has(cacheKey)) {
        const cached = resultCache.get(cacheKey)!
        if (await areFileVersionsFresh(cached.fileVersions)) {
          if (cached.images) images.push(...cached.images)
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: tool.name,
            content: modelToolContent(cached.resultStr, cached.isError, cached.data)
          })
          this.safeEmit(onEvent, {
            type: 'tool_result',
            callId: call.id,
            result: cached.resultStr,
            error: cached.isError,
            data: cached.data
          })
          continue
        }
        resultCache.delete(cacheKey)
      }

      // Execute the resolved target rather than following the originally
      // requested symlink again after the approval dialog.
      const { activity: _activity, ...toolArgs } = parsedArgs
      const executionArgs = isFileTool && (external || isPersonalPrompt) && !resolvedBatchTargets ? JSON.stringify({ ...toolArgs, path: actualTarget }) : executionArguments
      const declaredTargetFiles = policy.mutates
        ? extractToolTargetPaths(tool.name, executionArgs, agent).filter(target => target.isFile)
            .map(target => resolveWorkspacePath(execBoard, target.path).absPath)
        : []
      const workspaceTargetFiles: string[] = []
      for (const targetPath of declaredTargetFiles) {
        const canonicalTarget = await canonicalPath(targetPath).catch(() => targetPath)
        if (!isPersonalPromptTarget(blackboard, canonicalTarget)) {
          workspaceTargetFiles.push(targetPath)
        }
      }
      const targets = (hooks?.onMutationStart || config?.onBeforeMutate) ? workspaceTargetFiles : []
      if (abortSignal?.aborted || hooks?.shouldYield()) return false
      if (targets.length && config?.onBeforeMutate) await config.onBeforeMutate(targets).catch(() => {})
      if (hooks?.onBeforeExecution) await hooks.onBeforeExecution(call.id, tool.name, toolArgs)
      if (abortSignal?.aborted || hooks?.shouldYield()) return false
      const startMutation = policy.mutates && (declaredTargetFiles.length === 0 || workspaceTargetFiles.length > 0)
        ? hooks?.onMutationStart
        : undefined
      if (startMutation) {
        const reconciledResult = await startMutation({ callId: call.id, toolName: tool.name, argsJson: executionArgs, targetPaths: targets })
        if (abortSignal?.aborted || hooks?.shouldYield()) {
          if (reconciledResult === undefined) await hooks?.onMutationResult?.({ callId: call.id, error: true, result: '', notStarted: true })
          return false
        }
        if (reconciledResult !== undefined) {
          messages.push({ role: 'tool', tool_call_id: call.id, name: tool.name, content: reconciledResult })
          this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result: reconciledResult, data: { changed: false } })
          continue
        }
      }

      let toolRes: ToolResult
      const preExecuted = hooks?.getPreExecutedResult?.(call.id)
      if (preExecuted) {
        toolRes = preExecuted
      } else try {
        if (isCommand) {
          this.safeEmit(onEvent, { type: 'tool_progress', callId: call.id, executionStarted: true })
        }
        toolRes = await tool.execute(
          executionArgs,
          execBoard,
          abortSignal,
          (progress) => {
            this.safeEmit(onEvent, {
              type: 'tool_progress',
              callId: call.id,
              ...progress
            })
          }
        )
        if (
          isCommand &&
          toolRes.error &&
          !askedEscalation &&
          sandboxPolicy.profile !== 'unrestricted' &&
          config?.accessMode !== 'read-only' &&
          !blackboard.getArtifact('planMode') &&
          config?.confirmAction &&
          /\b(?:EPERM|EROFS|EACCES)\b|permission denied|operation not permitted|отказано в доступе|read-only|readonly/i.test(toolRes.formattedContent)
        ) {
          const retryApproved = await config.confirmAction({
            kind: 'command',
            command: commandText,
            target: commandAssessment?.externalPaths?.[0] || workspaceRoot,
            cwd: resolveWorkspacePath(blackboard, String(rawCwd || '.')).absPath,
            details: 'Команда ограничена OS sandbox. Разрешить однократный запуск без изоляции?'
          })
          if (retryApproved && !abortSignal?.aborted && !hooks?.shouldYield()) {
            const escalatedBoard = createScopedBlackboard(blackboard, {
              ...(config || {}),
              sandbox: { profile: 'unrestricted', network: 'on', writableRoots: [workspaceRoot] }
            })
            if (hooks?.onBeforeExecution) await hooks.onBeforeExecution(call.id, tool.name, toolArgs)
            if (!abortSignal?.aborted && !hooks?.shouldYield()) {
              toolRes = await tool.execute(
                executionArgs,
                escalatedBoard,
                abortSignal,
                (progress) => {
                  this.safeEmit(onEvent, {
                    type: 'tool_progress',
                    callId: call.id,
                    ...progress
                  })
                }
              )
            }
          }
        }
      } catch (err: unknown) {
        const error = err instanceof Error ? err : new Error(String(err))
        toolRes = {
          formattedContent: `Ошибка исполнения: ${error.message}`,
          error: true
        }
      }

      if (abortSignal?.aborted && policy.mutates && toolRes.error) {
        toolRes = { formattedContent: `Операция прервана во время выполнения; результат неизвестен, проверьте файл или состояние перед повтором.\n${toolRes.formattedContent}`, error: true }
      }

      const workspaceNotice = isFileTool && !isPersonalPrompt && !config?.workspacePath?.trim()
        ? `Рабочая папка не выбрана. Используется: ${resolveWorkspacePath(blackboard, '.').absPath}\n\n`
        : ''
      const rawOutputContent = workspaceNotice + toolRes.formattedContent
      const outputContent = toolRes.noTruncate
        ? OutputTruncator.truncate(rawOutputContent, Number.POSITIVE_INFINITY, 60, 140, 35000)
        : OutputTruncator.truncate(rawOutputContent)
      const isError = Boolean(toolRes.error)

      const logPath = (toolRes.data as { logPath?: unknown } | undefined)?.logPath
      if (typeof logPath === 'string' && logPath.trim()) {
        const allowed = (blackboard.getArtifact('allowedExternalReadPaths') as Set<string> | undefined) || new Set<string>()
        const canonical = await inspectWorkspacePath(blackboard, logPath).then(r => r.actualPath).catch(() => logPath)
        allowed.add(canonical)
        blackboard.setArtifact('allowedExternalReadPaths', allowed)
      }

      if (policy.mutates && policy.modifiesFiles !== false) {
        if (declaredTargetFiles.length === 0 || policy.domain === 'shell') {
          resultCache.clear()
        } else {
          const touchedSet = new Set(declaredTargetFiles.map(p => path.normalize(p)))
          for (const [key, entry] of resultCache) {
            if (!entry.fileVersions || entry.fileVersions.length === 0 || key.startsWith('list_dir:') || key.startsWith('find_files:') || key.startsWith('grep_files:')) {
              resultCache.delete(key)
              continue
            }
            if (entry.fileVersions.some(v => touchedSet.has(path.normalize(v.path)))) {
              resultCache.delete(key)
            }
          }
        }
      } else if (cacheKey && !isError) {
        const cachedPaths = resolvedBatchTargets?.length
          ? resolvedBatchTargets
          : isFileTool
            ? [actualTarget]
            : []
        const fileVersions = cachedPaths.length > 0 ? await captureFileVersions(cachedPaths) : undefined
        resultCache.set(cacheKey, {
          resultStr: outputContent,
          isError,
          data: toolRes.data,
          images: toolRes.images,
          ...(fileVersions ? { fileVersions } : {})
        })
      }

      if (toolRes.images) images.push(...toolRes.images)
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: tool.name,
        content: modelToolContent(outputContent, isError, toolRes.data)
      })

      if (
        isPersonalPrompt &&
        policy.mutates &&
        !isError &&
        (toolRes.data as { changed?: boolean } | undefined)?.changed !== false
      ) {
        config?.onUserPromptUpdated?.()
      }
      if (startMutation) {
        await hooks?.onMutationResult?.({
          callId: call.id, result: outputContent, error: isError, interrupted: Boolean(abortSignal?.aborted && isError)
        })
      }
      this.safeEmit(onEvent, {
        type: 'tool_result',
        callId: call.id,
        result: toolRes.displayContent || outputContent,
        error: isError,
        data: toolRes.data
      })
    }

    return true
  }
}
