import type { AgentEvent } from '../../../shared/agentEvents'
import { SHELL_START_TOOLS } from './ToolClassification'
import { VerificationTracker, isVerificationCommand } from './VerificationEvidence'

export interface WorkspaceCheck {
  command: string
  commandCwd: string
  scopeHash: string
  workspaceScope: { root: string; paths: string[] }
}

type AsyncCommandKind = 'process' | 'terminal'

interface TrackedAsyncCommand {
  check: WorkspaceCheck
  completed: boolean
}

export interface CommandVerificationInput {
  callId: string
  toolName: string
  parsedArgs: Record<string, unknown>
  resultEvent: Extract<AgentEvent, { type: 'tool_result' }>
  startedCheck?: WorkspaceCheck
  verification: VerificationTracker
}

export interface WatchdogStepInput {
  toolName: string
  fingerprint: string
  resultText?: string
  failed: boolean
  isPassiveRunningPoll: boolean
}

export interface WatchdogStepDecision {
  reminders: string[]
  stopForNoProgress: boolean
  fatalError?: string
}

const TERMINAL_STATES = new Set(['exited', 'failed', 'stopped'])

/**
 * Tracks passive polls, identical no-progress repeats, 2-step oscillation,
 * repeated tool failures, and async process/terminal verification checks.
 */
export class LoopWatchdog {
  private readonly asyncCommands = new Map<string, TrackedAsyncCommand>()
  private lastFailedCall = ''
  private repeatedFailures = 0
  private lastNoProgressFingerprint = ''
  private repeatedNoProgress = 0
  private noProgressWarningSent = false
  private consecutiveEmptyPolls = 0
  private readonly recentStepFingerprints: string[] = []
  private oscillationCount = 0

  private asyncKey(kind: AsyncCommandKind, id: string): string {
    return `${kind}:${id}`
  }

  private completeAsyncCommand(
    kind: AsyncCommandKind,
    id: string,
    toolName: string,
    callId: string,
    status: string,
    exitCode: unknown,
    result: string,
    verification: VerificationTracker
  ): void {
    if (!id) return
    const key = this.asyncKey(kind, id)
    const entry = this.asyncCommands.get(key)
    if (!entry || entry.completed) return
    verification.recordAttempt({
      toolName,
      ...entry.check,
      passed: status === 'exited' && exitCode === 0,
      sourceCallId: callId,
      result
    })
    entry.completed = true
  }

  /**
   * Records verification outcomes for command/validation tools and reports
   * whether the call was a passive running poll with no new output.
   */
  trackCommandVerification(input: CommandVerificationInput): boolean {
    const { callId, toolName, parsedArgs, resultEvent, startedCheck, verification } = input
    const isValidationTool = /^(verify|validate|test|check|lint|typecheck|build)(?:_|$)/i.test(toolName) && toolName !== 'verify_file'
    const commandCheck = startedCheck && SHELL_START_TOOLS.has(toolName) && isVerificationCommand(startedCheck.command)
      ? startedCheck
      : undefined

    if (toolName === 'process_start') {
      const data = resultEvent.data as { id?: unknown; status?: unknown; exitCode?: unknown } | undefined
      const processId = typeof data?.id === 'string' ? data.id : ''
      if (processId && commandCheck) {
        this.asyncCommands.set(this.asyncKey('process', processId), { check: commandCheck, completed: false })
      }
      const status = typeof data?.status === 'string' ? data.status : ''
      if (TERMINAL_STATES.has(status) && typeof data?.exitCode === 'number' && processId && commandCheck) {
        this.completeAsyncCommand('process', processId, toolName, callId, status, data.exitCode, resultEvent.result, verification)
      }
      return false
    }

    if (toolName === 'exec_command') {
      const data = resultEvent.data as { terminalSessionId?: unknown; status?: unknown; exitCode?: unknown } | undefined
      const sessionId = typeof data?.terminalSessionId === 'string' ? data.terminalSessionId : ''
      const status = typeof data?.status === 'string' ? data.status : ''
      if (sessionId && commandCheck) {
        this.asyncCommands.set(this.asyncKey('terminal', sessionId), { check: commandCheck, completed: false })
      }
      const stillRunning = status === 'running' || status === 'starting'
      if (!stillRunning && commandCheck) {
        const exitCode = data?.exitCode
        const passed = !resultEvent.error && (typeof exitCode === 'number'
          ? exitCode === 0
          : /\(завершено с кодом 0\b/i.test(resultEvent.result))
        verification.recordAttempt({ toolName, ...commandCheck, passed, sourceCallId: callId, result: resultEvent.result })
        if (sessionId) {
          const entry = this.asyncCommands.get(this.asyncKey('terminal', sessionId))
          if (entry) entry.completed = true
        }
      }
      return false
    }

    if (isValidationTool || commandCheck) {
      const exitCode = (resultEvent.data as { exitCode?: unknown } | undefined)?.exitCode
      const passed = !resultEvent.error && (typeof exitCode === 'number'
        ? exitCode === 0
        : /\(завершено с кодом 0\)/i.test(resultEvent.result) || isValidationTool)
      verification.recordAttempt({
        toolName,
        ...(commandCheck ?? { scopeHash: '' }),
        passed,
        sourceCallId: callId,
        result: resultEvent.result
      })
    }

    if (toolName === 'write_stdin' || toolName === 'process_poll') {
      const kind: AsyncCommandKind = toolName === 'process_poll' ? 'process' : 'terminal'
      const data = resultEvent.data as { id?: unknown; terminalSessionId?: unknown; status?: unknown; exitCode?: unknown; output?: unknown } | undefined
      const id = kind === 'process'
        ? (typeof data?.id === 'string' ? data.id : String(parsedArgs.process_id || ''))
        : (typeof data?.terminalSessionId === 'string' ? data.terminalSessionId : String(parsedArgs.session_id || ''))
      const status = typeof data?.status === 'string' ? data.status : ''
      if (TERMINAL_STATES.has(status)) {
        this.completeAsyncCommand(kind, id, toolName, callId, status, data?.exitCode, resultEvent.result, verification)
      }
      if (status === 'running' || status === 'starting') {
        if (kind === 'terminal') {
          return !parsedArgs.chars && !parsedArgs.signal && resultEvent.result.startsWith('(нет нового вывода)')
        }
        return typeof data?.output === 'string' && !data.output
      }
    }

    return false
  }

  /**
   * Evaluates a completed tool step for passive polling, no-progress repeats,
   * 2-step oscillation, and consecutive identical failures.
   */
  observeStep(input: WatchdogStepInput): WatchdogStepDecision {
    const { toolName, fingerprint, resultText, failed, isPassiveRunningPoll } = input
    const reminders: string[] = []
    let stopForNoProgress = false

    if (isPassiveRunningPoll) {
      this.consecutiveEmptyPolls++
      if (this.consecutiveEmptyPolls === 12) {
        reminders.push(
          '<system_reminder>\nФоновый процесс долго не выводит новых строк. Проверь, не ждёт ли он подтверждения/ввода или не завис ли (при необходимости отправь ввод или SIGINT через write_stdin).\n</system_reminder>'
        )
      } else if (this.consecutiveEmptyPolls >= 24) {
        stopForNoProgress = true
      }
    } else {
      this.consecutiveEmptyPolls = 0
    }

    const noProgressFingerprint = !isPassiveRunningPoll && resultText !== undefined && !failed && toolName !== 'lookup'
      ? `${fingerprint}:${resultText}`
      : ''
    if (noProgressFingerprint) {
      this.recentStepFingerprints.push(noProgressFingerprint)
      if (this.recentStepFingerprints.length > 8) this.recentStepFingerprints.shift()
    } else {
      this.recentStepFingerprints.length = 0
      this.oscillationCount = 0
    }

    if (noProgressFingerprint && noProgressFingerprint === this.lastNoProgressFingerprint) {
      this.repeatedNoProgress++
      if (this.repeatedNoProgress >= 2 && !this.noProgressWarningSent) {
        reminders.push(
          '<system_reminder>\nПовтор инструмента не добавил новых результатов или изменений. Смените стратегию: используйте другой инструмент или аргументы, проверьте состояние проекта либо задайте уточняющий вопрос. Не повторяйте тот же успешный вызов без новой причины.\n</system_reminder>'
        )
        this.noProgressWarningSent = true
      }
      if (this.repeatedNoProgress >= 3) stopForNoProgress = true
    } else {
      this.lastNoProgressFingerprint = noProgressFingerprint
      this.repeatedNoProgress = 0
      this.noProgressWarningSent = false
      // Detect 2-step oscillation pattern (A -> B -> A -> B) without progress
      if (this.recentStepFingerprints.length >= 4) {
        const len = this.recentStepFingerprints.length
        const a = this.recentStepFingerprints[len - 4]
        const b = this.recentStepFingerprints[len - 3]
        if (a !== b && this.recentStepFingerprints[len - 2] === a && this.recentStepFingerprints[len - 1] === b) {
          this.oscillationCount++
          if (this.oscillationCount === 1) {
            reminders.push(
              '<system_reminder>\nОбнаружено циклическое чередование одинаковых вызовов инструментов без прогресса. Смените стратегию: изучите другие файлы или логи, используйте другой подход или уточните задачу через ask_user.\n</system_reminder>'
            )
          } else {
            stopForNoProgress = true
          }
        }
      }
    }

    let fatalError: string | undefined
    if (failed) {
      this.repeatedFailures = fingerprint === this.lastFailedCall ? this.repeatedFailures + 1 : 1
      this.lastFailedCall = fingerprint
      if (this.repeatedFailures === 2) {
        reminders.push(
          '<system_reminder>\nОдинаковый вызов инструмента дважды завершился ошибкой. Проанализируй причину ошибки и измени подход, аргументы или инструмент — третья идентичная ошибка остановит выполнение.\n</system_reminder>'
        )
      }
      if (this.repeatedFailures >= 3) {
        fatalError = 'Агент остановлен: одинаковый вызов инструмента трижды завершился ошибкой. История сохранена.'
      }
    } else {
      this.lastFailedCall = ''
      this.repeatedFailures = 0
    }

    return {
      reminders,
      stopForNoProgress,
      ...(fatalError ? { fatalError } : {})
    }
  }
}
