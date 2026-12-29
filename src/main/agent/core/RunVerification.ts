import type { AgentVerificationIssue, AgentVerificationStatus } from '../../../shared/agentEvents'
import type { Blackboard } from './Blackboard'
import { isUnavailableWorkspaceSnapshot, isVerificationCommand, VerificationTracker, type CheckScope } from './VerificationEvidence'
import { checkText } from './CheckSpec'
import * as path from 'node:path'

export interface WorkspaceCheck {
  command: string
  commandCwd: string
  scopeHash: string
  workspaceScope: CheckScope
}

interface PendingCheck extends WorkspaceCheck {
  toolName: string
  sourceCallId: string
  terminalSessionId: string
}

type ReadExitCode = (sessionId: string, commandId: string) => number | null | undefined

/** Each command owns its evidence even when a persistent shell is reused or polled later. */
export class RunVerification extends VerificationTracker {
  private readonly pending = new Map<string, PendingCheck>()

  get running() {
    return [...this.pending.values()].map(({ command, commandCwd, workspaceScope, terminalSessionId }) => ({
      command, terminalSessionId, cwd: path.relative(workspaceScope.root, commandCwd).replace(/\\/g, '/') || '.'
    }))
  }

  get hasPending(): boolean { return this.pending.size > 0 }

  override computeStatus(): AgentVerificationStatus {
    const status = super.computeStatus()
    return this.hasPending && status === 'verified' ? 'unverified' : status
  }

  override issues(): AgentVerificationIssue[] {
    if (!this.hasPending) return super.issues()
    return [...this.running.map(({ command, cwd }) => ({ code: 'running', command, cwd, detail: 'Проверка ещё выполняется.' })),
      ...super.issues().filter(i => i.code !== 'no_evidence')]
  }

  /** For history and compaction only. Restored text never counts as fresh evidence. */
  describeChecks(): string[] {
    const attempts = this.toRunChecks().slice(-6).map(c =>
      (c.stale ? 'stale ' + c.staleReason : c.passed ? 'passed' : 'failed') + ' ' + checkText(c.command || c.toolName, c.commandCwd || '.').slice(0, 160))
    return [...attempts, ...this.running.map(c => 'running ' + c.terminalSessionId + ' ' + checkText(c.command, c.cwd).slice(0, 160))]
  }

  refreshPending(board: Blackboard): void {
    const readExit = board.getArtifact<ReadExitCode>('terminalExitCode')
    if (!readExit) return
    for (const [id, check] of this.pending) {
      const code = readExit(check.terminalSessionId, id)
      if (code === undefined) continue
      this.pending.delete(id)
      this.recordAttempt({ ...check, passed: code === 0, result: code === null ? 'Команда остановлена' : 'Код выхода ' + code })
    }
  }

  observe(
    toolName: string, sourceCallId: string, domain: string | undefined, started: WorkspaceCheck | undefined,
    event: { data?: unknown; error?: boolean; result: string }
  ): boolean {
    const data = event.data as {
      commandId?: string; terminalSessionId?: string; status?: string; exitCode?: number
      passed?: boolean; verified?: boolean; supersededBySteer?: boolean
    } | undefined
    if (data?.supersededBySteer) return false
    if (domain === 'shell' || (toolName === 'terminal' && data?.commandId)) {
      const key = data?.commandId
      const check = started && isVerificationCommand(started.command)
        ? { ...started, toolName, sourceCallId, terminalSessionId: data?.terminalSessionId ?? '' }
        : key ? this.pending.get(key) : undefined
      if (!check) return false
      if (data?.status === 'running' || data?.status === 'starting') {
        if (key) this.pending.set(key, check)
        return false
      }
      if (key) this.pending.delete(key)
      const passed = !event.error && data?.status !== 'stopped' && data?.exitCode === 0
      this.recordAttempt({ ...check, passed, result: event.result })
      return passed && !isUnavailableWorkspaceSnapshot(check.scopeHash)
    }
    if (domain !== 'analysis' && data?.verified !== true) return false
    const passed = !event.error && data?.passed !== false && data?.verified !== false
    this.recordAttempt({ toolName, sourceCallId, ...(started ?? { scopeHash: '' }), passed, result: event.result })
    return passed && !isUnavailableWorkspaceSnapshot(started?.scopeHash ?? '')
  }
}
