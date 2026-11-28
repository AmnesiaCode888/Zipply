import { createHash } from 'crypto'
import * as fs from 'fs/promises'
import { AgentBase } from './AgentBase'
import { Blackboard } from './Blackboard'
import { ContextCompactor, type OpenAiMessage } from './ContextCompactor'
import { AttachmentResolver } from './AttachmentResolver'
import { OutputTruncator } from './OutputTruncator'
import { ToolExecutionPolicy, ToolResult, ToolBase, ToolParameterDef, ToolApprovalRequest } from '../tools/ToolBase'
import type { OpenAiToolDefinition } from '../services/ChatService'
import type { AgentEvent } from '../../../shared/agentEvents'
import { requiresConfirmation, classifyCommand } from './CommandPolicy'
import { resolveWorkspacePath, inspectWorkspacePath } from '../tools/pathUtils'
import { executionArgumentKey } from './toolArguments'
import { extractToolTargetPaths } from './ToolPathExtractor'
import { resolveMemoryFileRole } from './AgentMemory'
import { resolveSandboxPolicy, type SandboxPolicy } from '../../../shared/sandbox'
import type { JournalToolStart, JournalToolResult } from './RunJournal'
import {
  DIR_OR_PATH_TOOLS,
  FILE_PATH_TOOLS,
  FILE_TOOLS_ALL,
  SHELL_PROGRESS_TOOLS,
  SHELL_START_TOOLS,
  extractPrimaryTargetPath,
  isWithinDirectory,
  parseToolArgumentsObject
} from './ToolClassification'

interface ToolExecutionHooks {
  shouldYield: () => boolean
  onBeforeExecution?: (callId: string, toolName: string, args: Record<string, unknown>) => Promise<void>
  onMutationStart?: (call: JournalToolStart) => Promise<string | undefined>
  onMutationResult?: (result: JournalToolResult) => Promise<void>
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

function isAllowedExternalRead(blackboard: Blackboard, actualPath: string, mutates: boolean, toolName: string): boolean {
  if (mutates || (toolName !== 'read_file' && toolName !== 'read_files')) return false
  if (resolveMemoryFileRole(blackboard, actualPath) === 'global') return true
  const allowedPaths = blackboard.getArtifact('allowedExternalReadPaths') as Set<string> | undefined
  if (allowedPaths?.has(actualPath)) return true
  const allowedRoots = blackboard.getArtifact('allowedExternalReadRoots') as Set<string> | undefined
  if (!allowedRoots?.size) return false
  for (const root of allowedRoots) {
    if (isWithinDirectory(root, actualPath)) return true
  }
  return false
}

function isWritableMemoryFile(blackboard: Blackboard, actualPath: string, toolName: string): boolean {
  if (toolName !== 'edit_file' && toolName !== 'write_file') return false
  return resolveMemoryFileRole(blackboard, actualPath) !== null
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

  static getPolicy(agent: AgentBase, toolName: string, args: Record<string, unknown>): ToolExecutionPolicy {
    const handler = agent.getHandler(toolName)
    if (!handler) return DEFAULT_POLICY
    return handler.getExecutionPolicy(args)
  }

  static buildToolDefs(agent: AgentBase, extraTools: ToolBase[] = [], readOnly = false): OpenAiToolDefinition[] {
    const allTools = [...agent.getTools(), ...extraTools].filter(
      (tool) => !readOnly || (!tool.getExecutionPolicy().mutates && tool.isAvailableInMode?.(true) !== false)
    )
    const serializeSchemaProperties = (props: Record<string, ToolParameterDef> | undefined): Record<string, unknown> => {
      const result: Record<string, unknown> = {}
      if (!props) return result
      // Preserve tool-declared property order (e.g. path before content) while keeping
      // output deterministic across turns for KV-cache stability.
      for (const key of Object.keys(props)) {
        const param = props[key]
        const propDef: Record<string, unknown> = {
          type: param.type,
          description: param.description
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
      const paramEntries = Object.entries(tool.parameters || {}) as Array<[string, ToolParameterDef]>
      const properties = serializeSchemaProperties(tool.parameters)
      const required = paramEntries
        .filter(([, param]) => Boolean(param.required))
        .map(([key]) => key)
        .sort()

      return {
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description,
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
      while (index < toolCalls.length && group.length < 4) {
        const call = toolCalls[index]
        const tool = agent.getHandler(call.name)
        const args = parseToolArgumentsObject(call.argumentsJson)
        if (!args) break
        if (!tool) break
        const policy = tool.getExecutionPolicy(args)
        if (policy.mutates || !policy.parallelSafe) break
        // External reads/commands or dangerous checks may open confirmation dialogs, which must be serial.
        const isCmd = SHELL_START_TOOLS.has(tool.name)
        const paths = call.name === 'read_files' && Array.isArray(args.files)
          ? (args.files as Array<{ path?: unknown }>).map(f => f?.path)
          : FILE_PATH_TOOLS.has(tool.name) || DIR_OR_PATH_TOOLS.has(tool.name)
            ? [extractPrimaryTargetPath(args, '.')]
            : isCmd
              ? [args.cwd || args.workdir || '.']
              : []
        let external = false
        for (const target of paths) {
          if (typeof target !== 'string') { external = true; break }
          try {
            const inspected = await inspectWorkspacePath(blackboard, target)
            if (inspected.external && !isAllowedExternalRead(blackboard, inspected.actualPath, policy.mutates, call.name)) {
              external = true; break
            }
          }
          catch { external = true; break }
        }
        if (!external && isCmd) {
          const rawCmd = args.command || args.cmd || ''
          const cmdText = Array.isArray(rawCmd) ? rawCmd.join(' ') : String(rawCmd)
          const wsRoot = resolveWorkspacePath(blackboard, '.').absPath
          const assessment = classifyCommand(cmdText, wsRoot)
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
      const parsedObject = parseToolArgumentsObject(call.argumentsJson)
      const parsedArgs = parsedObject ?? {}
      const displayInfo = tool?.getDisplayInfo?.(parsedArgs)
      this.safeEmit(onEvent, {
        type: 'tool_start',
        callId: call.id,
        toolName: call.name,
        args: parsedArgs,
        ...(displayInfo ? { displayLabel: displayInfo.label, displayTarget: displayInfo.targetName } : {})
      })

      const auth = await this.authorizeToolCall(agent, call, tool, parsedObject, parsedArgs, blackboard, abortSignal)
      if (!auth.approved) {
        if (hooks?.shouldYield()) return false
        messages.push({ role: 'tool', tool_call_id: call.id, name: auth.toolName, content: auth.errorResult })
        this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result: auth.errorResult, error: true })
        continue
      }

      const cacheKey = auth.policy.cacheable ? `${call.name}:${auth.executionArguments}` : null
      if (cacheKey && resultCache.has(cacheKey)) {
        const cached = resultCache.get(cacheKey)!
        if (await areFileVersionsFresh(cached.fileVersions)) {
          if (cached.images) images.push(...cached.images)
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: auth.tool.name,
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
      const executionArgs = auth.resolvedFiles
        ? JSON.stringify({ ...toolArgs, files: auth.resolvedFiles })
        : auth.isFileTool && (auth.external || auth.memoryWriteAuthorized)
          ? JSON.stringify({ ...toolArgs, path: auth.actualTarget })
          : auth.executionArguments
      const targets = auth.policy.mutates && (hooks?.onMutationStart || auth.config?.onBeforeMutate)
        ? extractToolTargetPaths(auth.tool.name, executionArgs).filter(target => target.isFile)
            .map(target => resolveWorkspacePath(auth.execBoard, target.path).absPath)
        : []

      if (abortSignal?.aborted || hooks?.shouldYield()) return false
      if (targets.length && auth.config?.onBeforeMutate) await auth.config.onBeforeMutate(targets).catch(() => {})
      if (hooks?.onBeforeExecution) await hooks.onBeforeExecution(call.id, auth.tool.name, toolArgs)
      if (abortSignal?.aborted || hooks?.shouldYield()) return false

      const startMutation = auth.policy.mutates ? hooks?.onMutationStart : undefined
      if (startMutation) {
        const reconciledResult = await startMutation({ callId: call.id, toolName: auth.tool.name, argsJson: executionArgs, targetPaths: targets })
        if (abortSignal?.aborted || hooks?.shouldYield()) {
          if (reconciledResult === undefined) await hooks?.onMutationResult?.({ callId: call.id, error: true, result: '', notStarted: true })
          return false
        }
        if (reconciledResult !== undefined) {
          messages.push({ role: 'tool', tool_call_id: call.id, name: auth.tool.name, content: reconciledResult })
          this.safeEmit(onEvent, { type: 'tool_result', callId: call.id, result: reconciledResult, data: { changed: false } })
          continue
        }
      }

      const toolRes = await this.executeToolWithRetry(auth, call, executionArgs, toolArgs, blackboard, onEvent, abortSignal, hooks)
      await this.finalizeToolResult(auth, call, toolRes, cacheKey, resultCache, images, messages, blackboard, Boolean(startMutation), onEvent, abortSignal, hooks)
    }

    return true
  }

  private static async authorizeToolCall(
    agent: AgentBase,
    call: AgentToolCall,
    tool: ToolBase | undefined,
    parsedObject: Record<string, unknown> | null,
    parsedArgs: Record<string, unknown>,
    blackboard: Blackboard,
    abortSignal?: AbortSignal
  ): Promise<
    | { approved: false; toolName: string; errorResult: string }
    | {
        approved: true
        tool: ToolBase
        policy: ToolExecutionPolicy
        executionArguments: string
        execBoard: Blackboard
        askedEscalation: boolean
        external: boolean
        memoryWriteAuthorized: boolean
        isCommand: boolean
        isFileTool: boolean
        isBatchRead: boolean
        actualTarget: string
        resolvedFiles?: Array<Record<string, unknown>>
        commandText: string
        commandAssessment?: ReturnType<typeof classifyCommand>
        sandboxPolicy: SandboxPolicy
        workspaceRoot: string
        rawCwd: string
        config: {
          accessMode?: string
          planMode?: boolean
          sandbox?: Partial<SandboxPolicy>
          workspacePath?: string
          confirmCommand?: (command: string) => Promise<boolean>
          confirmAction?: (action: ToolApprovalRequest) => Promise<boolean>
          onBeforeMutate?: (targets: string[]) => Promise<void>
        } | undefined
      }
  > {
    if (!parsedObject) {
      return { approved: false, toolName: call.name, errorResult: 'Ошибка: аргументы инструмента должны быть JSON-объектом.' }
    }

    const accessConfig = blackboard.getArtifact('config') as { accessMode?: string; planMode?: boolean } | undefined
    const isReadOnlyMode = Boolean(blackboard.getArtifact('planMode')) || accessConfig?.planMode === true || accessConfig?.accessMode === 'read-only'
    if (tool && isReadOnlyMode && (tool.getExecutionPolicy(parsedArgs).mutates || tool.isAvailableInMode?.(true) === false)) {
      return {
        approved: false,
        toolName: call.name,
        errorResult: blackboard.getArtifact('planMode') || accessConfig?.planMode === true
          ? 'Ошибка: инструмент недоступен в режиме планирования.'
          : 'Ошибка: инструмент недоступен в режиме только для чтения.'
      }
    }

    if (!tool) {
      return { approved: false, toolName: call.name, errorResult: `Ошибка: инструмент '${call.name}' не найден.` }
    }

    const executionArguments = executionArgumentKey(call.argumentsJson)
    const valErr = tool.validate(executionArguments)
    if (valErr) {
      return { approved: false, toolName: tool.name, errorResult: valErr }
    }

    const policy = this.getPolicy(agent, call.name, parsedArgs)
    const rawCommand = parsedArgs.command || parsedArgs.cmd || ''
    const commandText = Array.isArray(rawCommand) ? rawCommand.join(' ') : String(rawCommand)
    const isCommand = SHELL_START_TOOLS.has(tool.name)
    const config = blackboard.getArtifact('config') as {
      accessMode?: string
      planMode?: boolean
      sandbox?: Partial<SandboxPolicy>
      workspacePath?: string
      confirmCommand?: (command: string) => Promise<boolean>
      confirmAction?: (action: ToolApprovalRequest) => Promise<boolean>
      onBeforeMutate?: (targets: string[]) => Promise<void>
    } | undefined
    const workspaceRoot = resolveWorkspacePath(blackboard, '.').absPath
    const sandboxPolicy = resolveSandboxPolicy(
      { accessMode: config?.accessMode, planMode: config?.planMode ?? Boolean(blackboard.getArtifact('planMode')), sandbox: config?.sandbox },
      workspaceRoot
    )
    const commandAssessment = isCommand ? classifyCommand(commandText, workspaceRoot) : undefined
    const isAllowedSpillRead = (actual: string): boolean => isAllowedExternalRead(blackboard, actual, policy.mutates, tool.name)
    const isBatchRead = tool.name === 'read_files'
    const isFileTool = FILE_TOOLS_ALL.has(tool.name)
    let external = false
    let memoryWriteAuthorized = false
    let actualTarget = extractPrimaryTargetPath(parsedArgs, '.')
    let resolvedFiles: Array<Record<string, unknown>> | undefined
    const rawCwd = typeof parsedArgs.cwd === 'string' && parsedArgs.cwd.trim()
      ? parsedArgs.cwd
      : typeof parsedArgs.workdir === 'string' && parsedArgs.workdir.trim()
        ? parsedArgs.workdir
        : ''

    if (isCommand && rawCwd) {
      try {
        external = (await inspectWorkspacePath(blackboard, rawCwd)).external
      } catch (err) {
        return { approved: false, toolName: tool.name, errorResult: `Ошибка проверки пути cwd: ${err instanceof Error ? err.message : String(err)}` }
      }
    }
    if (isCommand && commandAssessment?.externalPaths?.length) {
      external = true
      actualTarget = commandAssessment.externalPaths[0]
    }
    const allowUnrestrictedExternal = config?.accessMode === 'unrestricted' && !blackboard.getArtifact('planMode') && config?.planMode !== true
    if (isBatchRead && Array.isArray(parsedArgs.files)) {
      resolvedFiles = []
      try {
        for (const value of parsedArgs.files) {
          const file = value as Record<string, unknown>
          const inspected = await inspectWorkspacePath(blackboard, String(file.path))
          if (inspected.external && !isAllowedSpillRead(inspected.actualPath) && !allowUnrestrictedExternal) {
            const action = { kind: 'file' as const, command: '', target: inspected.actualPath, cwd: workspaceRoot, details: 'Чтение файла в пакетном запросе' }
            if (!config?.confirmAction || !await config.confirmAction(action) || abortSignal?.aborted) {
              return { approved: false, toolName: tool.name, errorResult: 'Доступ к файлу отклонён пользователем или подтверждение недоступно.' }
            }
          }
          resolvedFiles.push({ ...file, path: inspected.actualPath })
        }
      } catch (err) {
        return { approved: false, toolName: tool.name, errorResult: `Ошибка проверки пути: ${err instanceof Error ? err.message : String(err)}` }
      }
    } else if (isFileTool) {
      try {
        const inspected = await inspectWorkspacePath(blackboard, actualTarget)
        actualTarget = inspected.actualPath
        memoryWriteAuthorized = isWritableMemoryFile(blackboard, inspected.actualPath, tool.name)
        external = inspected.external && !isAllowedSpillRead(inspected.actualPath) && !memoryWriteAuthorized
      } catch (err) {
        return { approved: false, toolName: tool.name, errorResult: `Ошибка проверки пути: ${err instanceof Error ? err.message : String(err)}` }
      }
    }

    const networkRequired = Boolean(isCommand && sandboxPolicy.network === 'off' && commandAssessment?.requiresNetwork)
    let execBoard: Blackboard = blackboard
    let askedEscalation = false
    const explicitApproval = tool.getApprovalRequest?.(parsedArgs)
    const requiresExplicitApproval = Boolean(explicitApproval && (
      explicitApproval.approvalPolicy !== 'respect_access_mode' || config?.accessMode !== 'unrestricted'
    ))
    const requiresExternalApproval = external && !allowUnrestrictedExternal
    const needsApproval = requiresExplicitApproval
      || requiresExternalApproval
      || (config?.accessMode === 'confirm' && policy.mutates && !policy.skipApproval && !memoryWriteAuthorized && tool.name !== 'apply_patch')
      || (isCommand && config?.accessMode !== 'unrestricted' && ((commandAssessment?.requiresConfirmation ?? requiresConfirmation(commandText, workspaceRoot)) || networkRequired))

    if (needsApproval) {
      const isLanguageServer = tool.name === 'code_intelligence' && policy.mutates
      const kind: 'command' | 'file' | 'network' = networkRequired && !external
        ? 'network'
        : isCommand || isLanguageServer
          ? 'command'
          : 'file'
      const details = isLanguageServer
        ? 'Языковой сервер может запускать программы и читать конфигурацию проекта.'
        : isCommand
          ? [commandAssessment?.reason, networkRequired ? commandAssessment?.networkReason : undefined].filter(Boolean).join(' ')
          : JSON.stringify(parsedArgs, null, 2)
      const action: ToolApprovalRequest = explicitApproval ?? {
        kind,
        command: isLanguageServer ? `Анализ кода: ${String(parsedArgs.path || '')}` : commandText,
        target: isFileTool ? actualTarget : isCommand && commandAssessment?.externalPaths?.length ? commandAssessment.externalPaths[0] : String(parsedArgs.path || tool.name),
        cwd: resolveWorkspacePath(blackboard, isCommand ? String(rawCwd || '.') : '.').absPath,
        details
      }
      const approved = config?.confirmAction
        ? await config.confirmAction(action)
        : isCommand && config?.confirmCommand
          ? await config.confirmCommand(commandText)
          : false
      askedEscalation = true
      if (!approved || abortSignal?.aborted) {
        return {
          approved: false,
          toolName: tool.name,
          errorResult: action.kind === 'mcp_connection'
            ? 'Подключение MCP отклонено или отменено. Не повторяй запрос без нового указания пользователя.'
            : 'Команда отклонена пользователем или подтверждение недоступно.'
        }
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

    return {
      approved: true,
      tool,
      policy,
      executionArguments,
      execBoard,
      askedEscalation,
      external,
      memoryWriteAuthorized,
      isCommand,
      isFileTool,
      isBatchRead,
      actualTarget,
      resolvedFiles,
      commandText,
      commandAssessment,
      sandboxPolicy,
      workspaceRoot,
      rawCwd,
      config
    }
  }

  private static async executeToolWithRetry(
    auth: Extract<Awaited<ReturnType<typeof ToolExecutor.authorizeToolCall>>, { approved: true }>,
    call: AgentToolCall,
    executionArgs: string,
    toolArgs: Record<string, unknown>,
    blackboard: Blackboard,
    onEvent: (evt: AgentEvent) => void,
    abortSignal?: AbortSignal,
    hooks?: ToolExecutionHooks
  ): Promise<ToolResult> {
    const emitProgress = (progress: Record<string, unknown>): void => {
      this.safeEmit(onEvent, { type: 'tool_progress', callId: call.id, ...progress })
    }
    let toolRes: ToolResult
    try {
      if (SHELL_PROGRESS_TOOLS.has(auth.tool.name)) {
        this.safeEmit(onEvent, { type: 'tool_progress', callId: call.id, executionStarted: true })
      }
      toolRes = await auth.tool.execute(executionArgs, auth.execBoard, abortSignal, emitProgress)
      if (
        auth.isCommand &&
        toolRes.error &&
        !auth.askedEscalation &&
        auth.sandboxPolicy.profile !== 'unrestricted' &&
        auth.config?.accessMode !== 'read-only' &&
        !blackboard.getArtifact('planMode') &&
        auth.config?.confirmAction &&
        /\b(?:EPERM|EROFS|EACCES)\b|permission denied|operation not permitted|отказано в доступе|read-only|readonly/i.test(toolRes.formattedContent)
      ) {
        const retryApproved = await auth.config.confirmAction({
          kind: 'command',
          command: auth.commandText,
          target: auth.commandAssessment?.externalPaths?.[0] || auth.workspaceRoot,
          cwd: resolveWorkspacePath(blackboard, String(auth.rawCwd || '.')).absPath,
          details: 'Команда ограничена OS sandbox. Разрешить однократный запуск без изоляции?'
        })
        if (retryApproved && !abortSignal?.aborted && !hooks?.shouldYield()) {
          const escalatedBoard = createScopedBlackboard(blackboard, {
            ...(auth.config || {}),
            sandbox: { profile: 'unrestricted', network: 'on', writableRoots: [auth.workspaceRoot] }
          })
          if (hooks?.onBeforeExecution) await hooks.onBeforeExecution(call.id, auth.tool.name, toolArgs)
          if (!abortSignal?.aborted && !hooks?.shouldYield()) {
            toolRes = await auth.tool.execute(executionArgs, escalatedBoard, abortSignal, emitProgress)
          }
        }
      }
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err))
      toolRes = { formattedContent: `Ошибка исполнения: ${error.message}`, error: true }
    }

    if (abortSignal?.aborted && auth.policy.mutates && toolRes.error) {
      toolRes = {
        formattedContent: `Операция прервана во время выполнения; результат неизвестен, проверьте файл или состояние перед повтором.\n${toolRes.formattedContent}`,
        error: true
      }
    }
    return toolRes
  }

  private static async finalizeToolResult(
    auth: Extract<Awaited<ReturnType<typeof ToolExecutor.authorizeToolCall>>, { approved: true }>,
    call: AgentToolCall,
    toolRes: ToolResult,
    cacheKey: string | null,
    resultCache: Map<string, CachedToolResult>,
    images: string[],
    messages: OpenAiMessage[],
    blackboard: Blackboard,
    startedMutation: boolean,
    onEvent: (evt: AgentEvent) => void,
    abortSignal?: AbortSignal,
    hooks?: ToolExecutionHooks
  ): Promise<void> {
    const workspaceNotice = auth.isFileTool && !auth.config?.workspacePath?.trim()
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

    if (auth.policy.mutates && auth.policy.modifiesFiles !== false) {
      resultCache.clear()
    } else if (cacheKey && !isError) {
      const cachedPaths = auth.isBatchRead && auth.resolvedFiles
        ? auth.resolvedFiles.map((f) => String(f.path))
        : (auth.tool.name === 'read_file' || auth.tool.name === 'list_dir') && auth.isFileTool
          ? [auth.actualTarget]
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
      name: auth.tool.name,
      content: modelToolContent(outputContent, isError, toolRes.data)
    })

    if (startedMutation) {
      await hooks?.onMutationResult?.({
        callId: call.id,
        result: outputContent,
        error: isError,
        interrupted: Boolean(abortSignal?.aborted && isError)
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
}
