import type { Blackboard } from '../core/Blackboard'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult, type ProgressCallback } from '../core/ToolBase'
import { isVerificationCommand, parseCheckSpec } from '../core/CheckSpec'
import type { RunVerification } from '../core/RunVerification'
import { TerminalTool } from './TerminalTool'
import { parseToolArgs } from './fs/fsShared'

export class VerifyTool extends ToolBase {
  constructor(private readonly terminal: TerminalTool) { super() }
  get name() { return 'verify' }
  get description() { return 'Run test, typecheck, lint or build. Poll via terminal read. status reports evidence.' }
  getReadOnlyDefinition() {
    return { description: 'Inspect verification status for this run.', parameters: { action: { type: 'string', required: true, enum: ['status'] } } }
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      action: { type: 'string', enum: ['run', 'status'], default: 'run' },
      command: { type: 'string', description: 'e.g. npm test or node --test tests/a.test.cjs' },
      cwd: { type: 'string' },
      yield_ms: { type: 'integer', minimum: 0, maximum: 30000 }
    }
  }
  getDisplayInfo(args: Record<string, unknown>) {
    return args.action === 'status' ? { label: 'Сверяю проверки' }
      : { ...this.terminal.getDisplayInfo({ ...args, action: 'run' }), label: 'Проверяю' }
  }
  getExecutionPolicy(args: Record<string, unknown> = {}): ToolExecutionPolicy {
    return args.action === 'status' ? { domain: 'meta', mutates: false, parallelSafe: false, cacheable: false }
      : this.terminal.getExecutionPolicy({ action: 'run' })
  }
  getCommandSpec(args: Record<string, unknown>) {
    return args.action === 'status' ? undefined : this.terminal.getCommandSpec({ ...args, action: 'run' })
  }
  validate(raw: string) {
    const args = parseToolArgs(raw)
    if (args?.action === 'status') return null
    if (!args || (args.action !== undefined && args.action !== 'run') ||
        typeof args.command !== 'string' || !isVerificationCommand(args.command) || !parseCheckSpec(args.command, '', 1)) {
      return 'Нужна команда проверки, например npm test, pytest, flutter test или node --test. Укажите рабочую папку в cwd. Запросы сведений выполняйте через terminal.'
    }
    return this.terminal.validate(raw)
  }
  async execute(raw: string, board: Blackboard, signal?: AbortSignal, progress?: ProgressCallback): Promise<ToolResult> {
    const error = this.validate(raw)
    if (error) return { error: true, formattedContent: error }
    const args = JSON.parse(raw)
    if (args.action === 'status') {
      const tracker = board.getArtifact<RunVerification>('verification')
      if (!tracker) return { error: true, formattedContent: 'Данные проверок недоступны.' }
      tracker.refreshPending(board)
      await tracker.recheckLiveFiles(signal)
      const checks = tracker.toRunChecks().map(c => ({
        command: c.command, cwd: c.commandCwd, scope: c.checkSpec?.scope, revision: c.checkSpec?.revision,
        scopeHash: c.scopeHash, passed: c.passed, stale: !!c.stale, staleReason: c.staleReason
      }))
      const running = tracker.running
      const status = running.length ? 'running' : tracker.computeStatus()
      const issues = tracker.issues()
      return { success: true, formattedContent: JSON.stringify({ status, checks, running, issues, missing: tracker.unverifiedCriteria() }),
        data: { checkStatus: status, issues, toolIcon: 'terminal' } }
    }
    return this.terminal.execute(JSON.stringify({ action: 'run', command: args.command, cwd: args.cwd ?? '.', yield_ms: args.yield_ms ?? 15000 }), board, signal, progress)
  }
}
