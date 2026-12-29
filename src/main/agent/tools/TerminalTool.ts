import * as fs from 'fs/promises'
import * as path from 'path'
import type { Blackboard } from '../core/Blackboard'
import { resolveSandboxPolicy, type SandboxPolicy } from '../../../shared/sandbox'
import type { TerminalOwner, TerminalShellPreference } from '../../../shared/terminal'
import { isTerminalLive } from '../../../shared/terminal'
import type { ChatConfig } from '../services/ChatService'
import { processManager } from '../services/ProcessManager'
import {
  TerminalSessionManager,
  terminalSessionManager,
  type CommandStepResult
} from '../services/TerminalSessionManager'
import { resolveTerminalShell } from '../services/TerminalShell'
import {
  ToolBase,
  type ProgressCallback,
  type ToolApprovalRequest,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult,
  type ToolTargetRef
} from '../core/ToolBase'
import { inspectWorkspacePath, resolveWorkspacePath } from '../core/agentWorkspacePath'
import { parseToolArgs } from './fs/fsShared'
import { isVerificationCommand } from '../core/CheckSpec'

type TerminalAction = 'run' | 'open' | 'write' | 'read' | 'list' | 'stop'

const VALID_ACTIONS = new Set<TerminalAction>(['run', 'open', 'write', 'read', 'list', 'stop'])
const DEFAULT_RUN_YIELD_MS = 5000
const DEFAULT_WRITE_YIELD_MS = 1500
const MAX_OUTPUT_LINES = 120
const MAX_OUTPUT_CHARS = 10_000
const INTERACTIVE_PROMPT_TAIL_RE = /(?:^>>\s*$|\[\s*[yY]\/[nN]\s*\]\s*:?\s*$|\(\s*[yY]\/[nN]\s*\)\s*:?\s*$|(?:password|passphrase|pin|passcode)\s*:?\s*$|continue\?\s*$|подтвердите.*:\s*$|\(yes\/no(?:\/\[fingerprint\])?\)\??\s*:?\s*$)/i

function describeExitCode(code: number): string | null {
  switch (code) {
    case 126:
      return 'код 126: файл не исполняемый или нет прав на запуск'
    case 127:
    case 9009:
      return `код ${code}: команда не найдена в PATH`
    case 130:
    case -1073741510:
      return `код ${code}: выполнение прервано сигналом прерывания (Ctrl+C / SIGINT)`
    case 137:
      return 'код 137: процесс принудительно убит (SIGKILL / лимит памяти)'
    case 143:
      return 'код 143: процесс остановлен сигналом SIGTERM'
    default:
      return null
  }
}

function hasUnquotedDoubleAmp(command: string): boolean {
  const stripped = command.replace(/'[^']*'|"[^"]*"/g, '')
  return /\s&&\s|&&/.test(stripped)
}

function resolveAction(args: Record<string, unknown>): TerminalAction | null {
  if (typeof args.action === 'string' && args.action.trim()) {
    const clean = args.action.trim().toLowerCase() as TerminalAction
    return VALID_ACTIONS.has(clean) ? clean : null
  }
  if (typeof args.command === 'string' && args.command.trim()) return 'run'
  if (typeof args.input === 'string' && typeof args.id === 'string') return 'write'
  if (typeof args.id === 'string' && args.id.trim()) return 'read'
  return 'list'
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function resolveTerminalContext(blackboard: Blackboard): {
  owner: TerminalOwner
  workspaceRoot: string
  requestId?: string
  shellPref?: TerminalShellPreference
  sandbox: SandboxPolicy
  redactSecrets: boolean
} {
  const config = blackboard.getArtifact('config') as (ChatConfig & {
    processOwner?: TerminalOwner
    requestId?: string
    sandbox?: Partial<SandboxPolicy>
    accessMode?: string
    planMode?: boolean
    redactTerminalSecrets?: boolean
  }) | undefined
  const workspaceRoot = resolveWorkspacePath(blackboard, '.').absPath
  const owner: TerminalOwner = config?.processOwner ?? {
    senderId: 0,
    sessionId: '__default__',
    workspace: workspaceRoot
  }
  const sandbox = resolveSandboxPolicy(
    {
      accessMode: config?.accessMode,
      planMode: config?.planMode ?? Boolean(blackboard.getArtifact('planMode')),
      sandbox: config?.sandbox
    },
    workspaceRoot
  )
  return {
    owner,
    workspaceRoot,
    requestId: config?.requestId,
    shellPref: config?.terminalShell,
    sandbox,
    redactSecrets: config?.redactTerminalSecrets !== false
  }
}

function buildStepPayload(
  res: CommandStepResult,
  action: TerminalAction,
  commandText: string | undefined,
  shellKind: string,
  emptyLabel: string
): ToolResult {
  const s = res.session
  const sessionLive = isTerminalLive(s.status)
  const commandDone = res.commandExitCode !== undefined && res.commandExitCode !== null
  const effectiveCode = commandDone ? res.commandExitCode! : s.exitCode
  const runningWait = sessionLive && !commandDone && action !== 'stop'

  const metaParts: string[] = [commandDone ? 'готов' : s.status]
  if (effectiveCode !== null) metaParts.push(`код ${effectiveCode}`)
  if (s.signal) metaParts.push(s.signal)
  if (s.background && runningWait) metaParts.push('фон')
  if (res.reusedSession) metaParts.push('контекст сохранён')

  const header = `Терминал ${s.id.slice(0, 8)} [${metaParts.join(', ')}] — ${s.cwd}`
  const trimmed = res.output.trimEnd()
  const idle = runningWait && trimmed.length === 0

  const hints: string[] = []
  if (
    effectiveCode !== null &&
    effectiveCode !== 0 &&
    commandText &&
    shellKind === 'powershell' &&
    !/powershell 7|pwsh/i.test(s.shell) &&
    hasUnquotedDoubleAmp(commandText)
  ) {
    hints.push("Подсказка: в Windows PowerShell 5.1 оператор '&&' не поддерживается — разделяйте команды через ';'.")
  }
  if (effectiveCode !== null && effectiveCode !== 0) {
    const codeHint = describeExitCode(effectiveCode)
    if (codeHint) hints.push(`Диагностика: ${codeHint}.`)
  }
  const lastVisibleLine = trimmed.split('\n').pop() ?? ''
  if (runningWait && lastVisibleLine && INTERACTIVE_PROMPT_TAIL_RE.test(lastVisibleLine)) {
    hints.push(`Терминал ожидает интерактивный ввод (найдено приглашение "${lastVisibleLine.slice(-48)}"). Отправьте ответ через action="write" или прервите через action="write" (input="\\u0003") / action="stop".`)
  } else if (action === 'run' && runningWait) {
    hints.push(`Команда выполняется в фоне. Чтение: action="read", ввод: action="write", стоп: action="stop" (id="${s.id.slice(0, 8)}").`)
  } else if (action === 'open' && sessionLive && !commandDone) {
    hints.push(`Интерактивный терминал готов (id="${s.id.slice(0, 8)}").`)
  }

  const body = trimmed || emptyLabel
  const hintBlock = hints.length > 0 ? `\n${hints.join('\n')}` : ''
  const failedCmd = action !== 'stop' && s.status !== 'stopped' && (s.status === 'failed' || (effectiveCode !== null && effectiveCode !== 0))

  return {
    formattedContent: `${header}\n${body}${hintBlock}`,
    ...(failedCmd ? { error: true } : { success: true }),
    noTruncate: true,
    data: {
      toolIcon: 'terminal',
      terminalSessionId: s.id,
      commandId: res.commandId ?? s.id,
      status: commandDone ? 'exited' : s.status,
      exitCode: effectiveCode,
      idle,
      ...(res.logPath ? { logPath: res.logPath } : {})
    }
  }
}

async function withProgressHeartbeat<T>(
  onProgress: ProgressCallback | undefined,
  fn: () => Promise<T>
): Promise<T> {
  if (!onProgress) return await fn()
  const startedAt = Date.now()
  const timer = setInterval(() => {
    const elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
    onProgress({ elapsedSeconds, statusText: 'Я всё ещё работаю' })
  }, 2000)
  try {
    return await fn()
  } finally {
    clearInterval(timer)
  }
}

/**
 * TerminalTool (`terminal`) — lean unified shell & persistent PTY session tool:
 * - `run` executes a command (auto-backgrounding long processes, or running inside an open `id`)
 * - `open` opens a persistent interactive PTY session
 * - `write` sends stdin / signals and returns unread delta
 * - `read` reads incremental output (or tail_lines) cleanly within context budget
 * - `list` lists active and recent terminals/processes in the current chat
 * - `stop` stops an AI-owned terminal session
 */
export class TerminalTool extends ToolBase {
  constructor(private readonly manager: TerminalSessionManager = terminalSessionManager) {
    super()
  }

  get name(): string {
    return 'terminal'
  }

  get description(): string {
    return 'Persistent shell. Servers: background=true. Read by id. Prefer file/web tools.'
  }

  getReadOnlyDefinition() {
    const { id, wait_ms, tail_lines } = this.parameters
    return { description: 'List or read existing terminals. Reading requires id.', parameters: { action: { type: 'string', required: true, enum: ['read','list'] }, id, wait_ms, tail_lines } }
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      action: {
        type: 'string',
        enum: ['run', 'open', 'write', 'read', 'list', 'stop']
      },
      command: {
        type: 'string',
        description: 'Command (run/open).'
      },
      id: {
        type: 'string',
        description: 'Session ID/prefix.'
      },
      input: {
        type: 'string',
        description: 'Stdin (\\n=Enter, \\u0003=Ctrl+C).'
      },
      cwd: {
        type: 'string'
      },
      yield_ms: {
        type: 'number',
        minimum: 0,
        maximum: 30000,
        description: 'Auto-background ms (default 5000).'
      },
      background: {
        type: 'boolean'
      },
      tail_lines: {
        type: 'number',
        minimum: 1,
        maximum: 200
      },
      wait_ms: {
        type: 'number',
        minimum: 0,
        maximum: 15000,
        description: 'Wait ms (read).'
      },
      signal: {
        type: 'string',
        enum: ['SIGINT', 'SIGKILL']
      },
      title: {
        type: 'string'
      }
    }
  }

  getExecutionPolicy(args: Record<string, unknown> = {}): ToolExecutionPolicy {
    const action = resolveAction(args)
    if (action === 'read' || action === 'list') {
      return {
        domain: 'read',
        mutates: false,
        parallelSafe: true,
        cacheable: false
      }
    }
    return {
      domain: 'shell',
      mutates: true,
      parallelSafe: false,
      cacheable: false,
      modifiesFiles: true
    }
  }

  getTargetPaths(): ToolTargetRef[] {
    return []
  }

  getCommandSpec(args: Record<string, unknown>): { command: string; cwd?: string } | undefined {
    const action = resolveAction(args)
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
    if (action === 'run' || action === 'open') {
      const cmd = typeof args.command === 'string' ? args.command.trim() : ''
      return { command: cmd || 'interactive shell', ...(cwd ? { cwd } : {}) }
    }
    if (action === 'write') {
      const input = typeof args.input === 'string' ? args.input : ''
      return { command: input, ...(cwd ? { cwd } : {}) }
    }
    if (action === 'stop') {
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      return { command: `stop terminal ${id}`.trim(), ...(cwd ? { cwd } : {}) }
    }
    return undefined
  }

  getApprovalRequest(args: Record<string, unknown>): ToolApprovalRequest | undefined {
    const action = resolveAction(args)
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
    if (action === 'open') {
      const cmd = typeof args.command === 'string' ? args.command.trim() : ''
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      return {
        kind: 'command',
        approvalPolicy: 'respect_access_mode',
        command: cmd || 'interactive shell',
        target: title || 'interactive shell',
        ...(cwd ? { cwd } : {}),
        details: 'Открытие интерактивной сессии терминала.'
      }
    }
    if (action === 'write') {
      const input = typeof args.input === 'string' ? args.input : ''
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      // Allow single-token prompt replies (Ctrl+C, Enter, y/n, index) without friction; require approval for arbitrary shell input.
      const isSimplePromptReply = /^(?:\u0003|\x03|\r?\n|[a-zA-Z0-9_-]{1,16}(?:\r?\n)?)$/.test(input)
      if (!isSimplePromptReply) {
        return {
          kind: 'command',
          approvalPolicy: 'respect_access_mode',
          command: input,
          target: id || 'terminal',
          ...(cwd ? { cwd } : {}),
          details: 'Отправка произвольного ввода или команды в интерактивный терминал.'
        }
      }
    }
    return undefined
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const action = resolveAction(args) ?? 'run'
    const cmd = typeof args.command === 'string' ? args.command.trim() : ''
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    const id = typeof args.id === 'string' ? args.id.trim().slice(0, 8) : ''

    if (action === 'run') {
      const targetName = cmd ? (cmd.length > 500 ? `${cmd.slice(0, 499)}…` : cmd) : id || undefined
      return { label: 'Выполняю команду', ...(targetName ? { targetName } : {}) }
    }
    if (action === 'open') return { label: 'Открываю терминал', ...(title || cmd ? { targetName: title || cmd } : {}) }
    if (action === 'write') return { label: 'Пишу в терминал', ...(id ? { targetName: id } : {}) }
    if (action === 'read') return { label: 'Читаю терминал', ...(id ? { targetName: id } : {}) }
    if (action === 'list') return { label: 'Проверяю терминалы' }
    return { label: 'Останавливаю терминал', ...(id ? { targetName: id } : {}) }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы terminal должны быть JSON-объектом.'
    const action = resolveAction(args)
    if (!action) {
      return `Ошибка: неизвестный action '${String(args.action)}'. Допустимо: run, open, write, read, list, stop.`
    }
    if (action === 'run' && (typeof args.command !== 'string' || !args.command.trim())) {
      return "Ошибка: для action='run' обязательно непустое поле command."
    }
    if (action === 'write') {
      if (typeof args.id !== 'string' || !args.id.trim()) {
        return "Ошибка: для action='write' укажите id терминала."
      }
      if (typeof args.input !== 'string' || args.input.length === 0) {
        return "Ошибка: для action='write' укажите непустое поле input."
      }
    }
    if ((action === 'read' || action === 'stop') && (typeof args.id !== 'string' || !args.id.trim())) {
      return `Ошибка: для action='${action}' укажите id терминала (или list для просмотра доступных).`
    }
    if (args.cwd !== undefined && typeof args.cwd !== 'string') {
      return 'Ошибка: поле cwd должно быть строкой.'
    }
    return null
  }

  async execute(
    argumentsJson: string,
    blackboard: Blackboard,
    abortSignal?: AbortSignal,
    onProgress?: ProgressCallback
  ): Promise<ToolResult> {
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      return { formattedContent: valErr || 'Ошибка параметров terminal.', error: true }
    }

    const action = resolveAction(args)!
    const ctx = resolveTerminalContext(blackboard)
    blackboard.setArtifact('terminalExitCode', (sessionId: string, commandId: string) =>
      this.manager.getCommandExitCode(ctx.owner, sessionId, commandId), false)
    const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '.'
    const shellInfo = resolveTerminalShell(ctx.shellPref)

    if (action === 'list') {
      const sessions = this.manager.list(ctx.owner)
      const procs = processManager.list(ctx.owner)
      if (sessions.length === 0 && procs.length === 0) {
        return {
          formattedContent: 'Активных и недавних терминалов или процессов в этом чате нет.',
          success: true,
          data: { toolIcon: 'terminal', count: 0 }
        }
      }
      const lines: string[] = []
      for (const s of sessions) {
        const meta = [s.origin, s.status, ...(s.exitCode !== null ? [`код ${s.exitCode}`] : []), ...(s.background && isTerminalLive(s.status) ? ['фон'] : [])].join(', ')
        const desc = s.command && s.command !== s.shell ? s.command : s.title
        lines.push(`- ${s.id.slice(0, 8)} [${meta}] ${desc} (${s.cwd})`)
      }
      for (const p of procs) {
        lines.push(`- ${p.id.slice(0, 8)} [proc, ${p.status}] ${p.command} (${p.cwd})`)
      }
      return {
        formattedContent: `Терминалы и процессы (${lines.length}):\n${lines.join('\n')}`,
        success: true,
        noTruncate: true,
        data: { toolIcon: 'terminal', count: lines.length }
      }
    }

    let resolvedCwd = ctx.workspaceRoot
    if (action === 'run' || action === 'open') {
      try {
        const inspected = await inspectWorkspacePath(blackboard, rawCwd)
        const stat = await fs.stat(inspected.actualPath)
        if (!stat.isDirectory()) {
          return {
            formattedContent: `Ошибка: cwd '${rawCwd}' не является директорией (укажите папку, например '${path.dirname(rawCwd)}').`,
            error: true
          }
        }
        resolvedCwd = inspected.actualPath
      } catch (err) {
        return {
          formattedContent: `Ошибка cwd '${rawCwd}': ${err instanceof Error ? err.message : String(err)}`,
          error: true
        }
      }
    }

    try {
      if (action === 'open') {
        const res = await withProgressHeartbeat(onProgress, () => this.manager.openAiShell({
          owner: ctx.owner,
          cwd: resolvedCwd,
          requestId: ctx.requestId,
          shellPreference: ctx.shellPref,
          title: typeof args.title === 'string' ? args.title : undefined,
          initialCommand: typeof args.command === 'string' && args.command.trim() ? args.command.trim() : undefined,
          yieldTimeMs: args.yield_ms !== undefined ? clampInt(args.yield_ms, 1500, 0, 30000) : undefined,
          maxLines: MAX_OUTPUT_LINES,
          maxChars: MAX_OUTPUT_CHARS,
          sandbox: ctx.sandbox,
          redactSecrets: ctx.redactSecrets,
          abortSignal,
          onSession: s => onProgress?.({ statusText: `Терминал ${s.id.slice(0, 8)} открыт` })
        }))
        return buildStepPayload(res, 'open', typeof args.command === 'string' ? args.command : undefined, shellInfo.kind, '(терминал готов к вводу)')
      }

      if (action === 'run') {
        const command = (args.command as string).trim()
        const targetId = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined
        // Verification snapshots use the workspace root by default. A reused
        // shell may still be in the directory of a previous command.
        const explicitCwd = (typeof args.cwd === 'string' && args.cwd.trim()) || isVerificationCommand(command)
          ? resolvedCwd
          : undefined
        const yieldTimeMs = clampInt(args.yield_ms, DEFAULT_RUN_YIELD_MS, 0, 30000)

        if (targetId) {
          const summary = this.manager.getSummary(ctx.owner, targetId)
          if (summary.origin === 'user') {
            return {
              formattedContent: `Ошибка: терминал ${summary.id.slice(0, 8)} открыт пользователем — писать в него нельзя (доступно только чтение через action="read").`,
              error: true
            }
          }
          if (!isTerminalLive(summary.status)) {
            return {
              formattedContent: `Ошибка: терминал ${summary.id.slice(0, 8)} уже завершён (${summary.status}, код ${summary.exitCode ?? '—'}). Запустите без id — создастся или переиспользуется рабочий терминал.`,
              error: true
            }
          }
          const needsMoreSandbox =
            (ctx.sandbox.profile === 'unrestricted' && summary.sandboxProfile && summary.sandboxProfile !== 'unrestricted') ||
            (ctx.sandbox.network === 'on' && summary.sandboxNetwork && summary.sandboxNetwork !== 'on')
          if (needsMoreSandbox) {
            return {
              formattedContent: `Ошибка: терминал ${summary.id.slice(0, 8)} ограничен песочницей (${summary.sandboxProfile}, network=${summary.sandboxNetwork ?? 'off'}), а для команды запрошены повышенные права (${ctx.sandbox.profile}, network=${ctx.sandbox.network}). Запустите без id, чтобы открыть новую подходящую сессию.`,
              error: true
            }
          }
          const res = await withProgressHeartbeat(onProgress, () => this.manager.runInSession(
            ctx.owner,
            summary.id,
            command,
            {
              ...(explicitCwd ? { cwd: explicitCwd } : {}),
              yieldTimeMs,
              maxLines: MAX_OUTPUT_LINES,
              maxChars: MAX_OUTPUT_CHARS,
              reusedSession: true,
              redactSecrets: ctx.redactSecrets
            },
            abortSignal
          ))
          return buildStepPayload(res, 'run', command, shellInfo.kind, '(вывода нет)')
        }

        if (args.background === true) {
          const res = await this.manager.startCommand({
            owner: ctx.owner,
            command,
            cwd: resolvedCwd,
            requestId: ctx.requestId,
            shellPreference: ctx.shellPref,
            title: typeof args.title === 'string' ? args.title : undefined,
            background: true,
            autoBackground: true,
            yieldTimeMs: 0,
            maxLines: MAX_OUTPUT_LINES,
            maxChars: MAX_OUTPUT_CHARS,
            sandbox: ctx.sandbox,
            redactSecrets: ctx.redactSecrets,
            abortSignal,
            onSession: s => onProgress?.({ statusText: s.title })
          })
          return buildStepPayload(res, 'run', command, shellInfo.kind, '(запущено в фоне)')
        }

        // Reuse an active persistent AI session only when its sandbox policy matches the requested policy.
        const reusable = this.manager.findReusableAiSession(ctx.owner, ctx.sandbox)
        if (reusable) {
          const res = await withProgressHeartbeat(onProgress, () => this.manager.runInSession(
            ctx.owner,
            reusable.id,
            command,
            {
              ...(explicitCwd ? { cwd: explicitCwd } : {}),
              yieldTimeMs,
              maxLines: MAX_OUTPUT_LINES,
              maxChars: MAX_OUTPUT_CHARS,
              reusedSession: true,
              redactSecrets: ctx.redactSecrets
            },
            abortSignal
          ))
          return buildStepPayload(res, 'run', command, shellInfo.kind, '(вывода нет)')
        }

        const res = await withProgressHeartbeat(onProgress, () => this.manager.openAiShell({
          owner: ctx.owner,
          cwd: resolvedCwd,
          requestId: ctx.requestId,
          shellPreference: ctx.shellPref,
          title: typeof args.title === 'string' ? args.title : undefined,
          initialCommand: command,
          yieldTimeMs,
          maxLines: MAX_OUTPUT_LINES,
          maxChars: MAX_OUTPUT_CHARS,
          sandbox: ctx.sandbox,
          redactSecrets: ctx.redactSecrets,
          abortSignal,
          onSession: s => onProgress?.({ statusText: s.title })
        }))
        return buildStepPayload(res, 'run', command, shellInfo.kind, '(вывода нет)')
      }

      if (action === 'write') {
        const targetId = (args.id as string).trim()
        const summary = this.manager.getSummary(ctx.owner, targetId)
        if (summary.origin === 'user') {
          return {
            formattedContent: `Ошибка: терминал ${summary.id.slice(0, 8)} открыт пользователем — отправлять туда ввод запрещено (используйте action="read").`,
            error: true
          }
        }
        if (!isTerminalLive(summary.status)) {
          return {
            formattedContent: `Ошибка: терминал ${summary.id.slice(0, 8)} уже завершён (${summary.status}, код ${summary.exitCode ?? '—'}) и не принимает ввод. Откройте новый через action="open".`,
            error: true
          }
        }
        const rawInput = args.input as string
        const res = await withProgressHeartbeat(onProgress, () => this.manager.writeInput(
          ctx.owner,
          summary.id,
          rawInput,
          {
            yieldTimeMs: clampInt(args.yield_ms, DEFAULT_WRITE_YIELD_MS, 0, 30000),
            maxLines: MAX_OUTPUT_LINES,
            maxChars: MAX_OUTPUT_CHARS
          },
          abortSignal
        ))
        return buildStepPayload(res, 'write', rawInput, shellInfo.kind, '(нового вывода нет)')
      }

      if (action === 'read') {
        const targetId = (args.id as string).trim()
        const waitMs = clampInt(args.wait_ms, 0, 0, 15000)
        const execRead = () => this.manager.readOutput(
          ctx.owner,
          targetId,
          {
            waitMs,
            tailLines: args.tail_lines !== undefined ? clampInt(args.tail_lines, 80, 1, 200) : undefined,
            maxLines: MAX_OUTPUT_LINES,
            maxChars: MAX_OUTPUT_CHARS
          },
          abortSignal
        )
        const res = waitMs > 0 ? await withProgressHeartbeat(onProgress, execRead) : await execRead()
        return buildStepPayload(res, 'read', undefined, shellInfo.kind, '(новых строк нет)')
      }

      // action === 'stop'
      const targetId = (args.id as string).trim()
      const summary = this.manager.getSummary(ctx.owner, targetId)
      if (summary.origin === 'user') {
        return {
          formattedContent: `Ошибка: терминал ${summary.id.slice(0, 8)} принадлежит пользователю — ИИ может останавливать только свои терминалы.`,
          error: true
        }
      }
      if (!isTerminalLive(summary.status)) {
        return {
          formattedContent: `Терминал ${summary.id.slice(0, 8)} уже остановлен (${summary.status}, код ${summary.exitCode ?? '—'}).`,
          success: true,
          data: { toolIcon: 'terminal', terminalSessionId: summary.id, status: summary.status, exitCode: summary.exitCode }
        }
      }
      const sig = args.signal === 'SIGINT' ? 'SIGINT' : 'SIGKILL'
      const res = await this.manager.writeInput(ctx.owner, summary.id, '', {
        signal: sig,
        maxLines: 60,
        maxChars: 4000
      })
      return buildStepPayload(res, 'stop', undefined, shellInfo.kind, '(остановлен)')
    } catch (err) {
      return {
        formattedContent: `Ошибка terminal: ${err instanceof Error ? err.message : String(err)}`,
        error: true
      }
    }
  }
}
