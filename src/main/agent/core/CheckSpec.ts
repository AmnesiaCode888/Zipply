import * as path from 'node:path'
import type { CheckSpec } from '../../../shared/agentEvents'

/** Evidence is intentionally narrower than permission to launch a shell command.
 * Parse the literal subset shared by PowerShell, cmd and POSIX shells. Unsupported
 * expansion, redirection or ambiguous token boundaries never produce proof. */
const runners = [
  /^(?:npm|pnpm|yarn|bun)\s+(?:(?:run|run-script)\s+)?(?:test|lint|typecheck|check|build|verify|validate)(?=[:\s]|$)/i,
  /^(?:(?:npx|bunx)\s+|(?:npm|pnpm|yarn|bun)\s+(?:exec|x)\s+)?(?:tsc|eslint|vitest|jest|mocha|pytest|playwright\s+test)(?=\s|$)/i,
  /^node\s+--test(?=\s|$)/i,
  /^(?:python3?|py)\s+-m\s+(?:pytest|unittest)(?=\s|$)/i,
  /^(?:cargo|go|dotnet|gradlew?|mvnw?|flutter|dart)\s+(?:test|check|build|verify|analyze)(?=\s|$)/i
]

const information = /^(?:--?(?:version|help|list(?:-tests|-files|-reporter|tests|files|only|filesonly)?|collect-?only|show-?config|print-?config|init|dry-?run|no-?run|fixtures|markers|trace-config|setup-only|explainfiles|no-tests|skip-tests|passwithnotests|config-debug)|-h|-\?|\/\?|--?info|--?watch(?:all)?|--?cache-clear-only)(?:=|$)/i

function literalArgs(command: string): string[] | undefined {
  const value = command.trim()
  if (!value || /[\r\n|<>`$%!\0]|\\["'\s]/.test(value)) return
  const argv: string[] = []
  for (const [index, part] of value.split(/\s*(&&|;)\s*/).entries()) {
    if (index % 2) {
      if (part === ';' && (index !== 1 || argv[0]?.toLowerCase() !== 'cd')) return
      argv.push(part)
      continue
    }
    if (!part || /[&^]/.test(part)) return
    const args: string[] = []
    const token = /(?:"([^"]*)"|'([^']*)'|([^\s'"]+))(?:\s+|$)/y
    while (token.lastIndex < part.length) {
      const m = token.exec(part)
      if (!m) return
      args.push(m[1] ?? m[2] ?? m[3])
    }
    const cd = index === 0 && /^cd(?:\s+\/d)?\s+/i.test(part) && args.length === (args[1]?.toLowerCase() === '/d' ? 3 : 2)
    if (!cd && (!runners.some(pattern => pattern.test(part)) ||
        args.some(arg => information.test(arg) || arg === '-V' || /^-D(?:skipTests|maven.test.skip)(?:=true)?$/i.test(arg)) ||
        args.includes('-v') && !args.some(arg => /^(?:pytest|unittest|vitest|jest|mocha)$/.test(arg)))) return
    argv.push(...args)
  }
  if (argv[0]?.toLowerCase() === 'cd' && !argv.some(arg => arg === '&&' || arg === ';')) return
  return argv
}

export function isVerificationCommand(command: string): boolean {
  return Boolean(literalArgs(command))
}

function unquote(s: string): string {
  return /^(["`]).*\1$/.test(s) ? s.slice(1, -1) : s
}

export function parseCheckSpec(text: string, id: string, revision: number): CheckSpec | undefined {
  const scoped = /^in\s+(`[^`]+`|"[^"]+"|\S+):\s+(.+)$/i.exec(text.trim())
  const command = unquote((scoped?.[2] ?? text.trim()).replace(/\s+(?:passes|succeeds|exits with (?:code )?0|проходит)\.?$/i, ''))
  const argv = literalArgs(command)
  // A directory change embedded in a shell script may fail independently of
  // the test (e.g. "cd bad; pytest"). Require an explicit cwd for evidence.
  if (!argv || argv[0].toLowerCase() === 'cd') return
  const raw = scoped ? unquote(scoped[1]) : '.'
  if (!raw.trim() || path.isAbsolute(raw) || /[\r\n\0"`]/.test(raw)) return
  const cwd = path.posix.normalize(raw.replace(/\\/g, '/')).replace(/\/+$/, '') || '.'
  if (cwd === '..' || cwd.startsWith('../')) return
  const kind = /\b(?:test|pytest|unittest|vitest|jest|mocha)\b/i.test(command) ? 'test'
    : /\b(?:lint|eslint|analyze)\b/i.test(command) ? 'lint'
    : /\b(?:tsc|typecheck)\b/i.test(command) ? 'typecheck'
    : /\bbuild\b/i.test(command) ? 'build' : 'check'
  return { id, revision, argv, kind, cwd, scope: cwd === '.' ? 'workspace' : 'package', expected: 'exit_code_0' }
}

export function checkText(command: string, cwd: string): string {
  return !cwd || cwd === '.' ? command : 'in "' + cwd.replace(/\\/g, '/') + '": ' + command
}

export type PlannedCheck = { command: string; cwd?: string; replaces?: string; reason?: string }
export interface CheckReplacement { previous: string; next: string; reason: string }

export function planChecks(legacy: unknown, typed: unknown): PlannedCheck[] | undefined {
  if ((legacy !== undefined && !Array.isArray(legacy)) || (typed !== undefined && !Array.isArray(typed))) return
  const result: PlannedCheck[] = []
  for (const text of legacy ?? []) {
    if (typeof text !== 'string' || text.length > 500 || !parseCheckSpec(text, '', 1)) return
    result.push({ command: text.trim() })
  }
  for (const input of typed ?? []) {
    if (typeof input?.command !== 'string' || !isVerificationCommand(input.command) ||
        (input.cwd !== undefined && typeof input.cwd !== 'string')) return
    const command = checkText(input.command.trim(), input.cwd?.trim() || '.')
    if (command.length > 500 || !parseCheckSpec(command, '', 1)) return
    const { replaces, reason } = input
    if (replaces !== undefined && (typeof replaces !== 'string' || !replaces.trim() ||
        typeof reason !== 'string' || !reason.trim() || reason.length > 320)) return
    result.push({ command, ...(replaces && { replaces: replaces.trim(), reason: reason.trim() }) })
  }
  return result.length && result.length <= 8 ? result : undefined
}
