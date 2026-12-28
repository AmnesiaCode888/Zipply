import { ChildProcess, spawn } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { StringDecoder } from 'string_decoder'
import type {
  TerminalEvent,
  TerminalLaunchOptions,
  TerminalOwner,
  TerminalSessionOrigin,
  TerminalSessionSnapshot,
  TerminalSessionStatus,
  TerminalSessionSummary,
  TerminalShellPreference
} from '../../../shared/terminal'
import { isTerminalLive, parseShellArgs } from '../../../shared/terminal'
import type { SandboxNetworkPolicy, SandboxPolicy, SandboxProfile } from '../../../shared/sandbox'
import { formatForLlm, normalizeTerminalText, redactTerminalSecrets } from './TerminalOutputNormalizer'
import { ProcessSandbox, processSandbox } from './ProcessSandbox'
import { applyDependencyEnvironment } from './DependencyEnvironment'
import { CMD_SOURCE_ENV, commandShellArgs, interactiveShellArgs, resolveTerminalShell } from './TerminalShell'

interface PtyLike {
  pid: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): { dispose(): void }
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: { name?: string; cols?: number; rows?: number; cwd?: string; env?: Record<string, string> }
  ): PtyLike
}

interface SentinelWaiter {
  token: string
  resolve: (info: { exitCode: number; cwd?: string }) => void
}

interface SessionEntry {
  id: string
  owner: TerminalOwner
  requestId?: string
  toolCallId?: string
  origin: TerminalSessionOrigin
  background?: boolean
  reusable?: boolean
  busy?: boolean
  shellKind?: 'powershell' | 'cmd' | 'posix' | 'fish'
  sandboxProfile?: SandboxProfile
  sandboxNetwork?: SandboxNetworkPolicy
  sandboxRootsKey?: string
  redactSecrets?: boolean
  title: string
  command: string
  cwd: string
  shell: string
  tty: boolean
  status: TerminalSessionStatus
  exitCode: number | null
  signal: string | null
  startedAt: number
  endedAt?: number
  rawBuffer: string
  rawOffset: number
  llmCursor: number
  pty?: PtyLike
  child?: ChildProcess
  sandboxCleanup?: () => Promise<void>
  cleanupPromise?: Promise<void>
  events: EventEmitter
  stopping: boolean
  exitSeen: boolean
  stopPromise?: Promise<void>
  closeFallbackTimer?: NodeJS.Timeout
  commandId?: string
  commandExitCode?: number
  previousCommand?: { id: string; exitCode: number }
  activeSentinel?: SentinelWaiter
  sentinelPartial?: string
  inSentinelEcho?: boolean
}

export interface StartCommandOptions {
  owner: TerminalOwner
  command: string
  cwd: string
  requestId?: string
  toolCallId?: string
  shellPreference?: TerminalShellPreference
  title?: string
  background?: boolean
  autoBackground?: boolean
  yieldTimeMs?: number
  tty?: boolean
  cols?: number
  rows?: number
  maxLines?: number
  maxChars?: number
  dependencyPaths?: string[]
  sandbox?: SandboxPolicy
  redactSecrets?: boolean
  abortSignal?: AbortSignal
  onSession?: (session: TerminalSessionSummary) => void
  onOutput?: (delta: string) => void
}

export interface CommandStepResult {
  session: TerminalSessionSummary
  output: string
  rawCursor: number
  truncated: boolean
  logPath?: string
  commandId?: string
  commandExitCode?: number | null
  reusedSession?: boolean
}

const MAX_RAW_BUFFER = 512 * 1024
const RETENTION_MS = 30 * 60 * 1000
const MAX_RETAINED_ENDED = 30
const MAX_LIVE_GLOBAL = 24
const MAX_LIVE_PER_OWNER = 8
const QUIET_WINDOW_MS = 180
const PROMPT_IDLE_MS = 3000

const SENSITIVE_ENV_RE = /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|COOKIE|CREDENTIAL|AUTH)$/i
const INTERACTIVE_PROMPT_RE = /(?:^>>\s*$|\[\s*[yY]\/[nN]\s*\]\s*:?\s*$|\(\s*[yY]\/[nN]\s*\)\s*:?\s*$|(?:password|passphrase|pin|passcode)\s*:?\s*$|continue\?\s*$|подтвердите.*:\s*$|\(yes\/no(?:\/\[fingerprint\])?\)\??\s*:?\s*$)/i
const OSC_633_RE = /\x1b\]633;[^\x07\x1b]*(?:\x07|\x1b\\)/g
// A PTY or pipe can split the completion marker even inside its first bytes.
const PARTIAL_DONE_RE = /(?:_|__|__Z|__ZD|__ZDO|__ZDON|__ZDONE)$/

function sandboxRootsKey(roots?: string[]): string {
  if (!roots?.length) return ''
  return [...new Set(roots.map((r) => path.resolve(r)))].sort().join('\0')
}

function sandboxMatches(entry: SessionEntry, sandbox?: SandboxPolicy): boolean {
  if (!sandbox) return true
  const entryNetwork = entry.sandboxNetwork ?? (entry.sandboxProfile === 'unrestricted' ? 'on' : 'off')
  if (entry.sandboxProfile !== sandbox.profile) return false
  if (entryNetwork !== sandbox.network) return false
  return (entry.sandboxRootsKey ?? '') === sandboxRootsKey(sandbox.writableRoots)
}

let cachedPtyModule: NodePtyModule | null | undefined

function loadNodePty(): NodePtyModule | null {
  if (cachedPtyModule !== undefined) return cachedPtyModule
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node-pty') as NodePtyModule
    cachedPtyModule = typeof mod?.spawn === 'function' ? mod : null
  } catch {
    cachedPtyModule = null
  }
  return cachedPtyModule
}

export function detectDefaultShell(): { shell: string; name: string } {
  return resolveTerminalShell('auto')
}

export function sanitizeEnv(
  baseEnv: NodeJS.ProcessEnv,
  tty: boolean,
  nonInteractiveAi = true
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue
    if (SENSITIVE_ENV_RE.test(key)) continue
    if (key === 'NODE_TEST_CONTEXT') continue
    result[key] = value
  }
  result.PYTHONIOENCODING = 'utf-8'
  result.TERM = tty ? 'xterm-256color' : 'dumb'
  if (tty) {
    result.COLORTERM = 'truecolor'
  }
  if (nonInteractiveAi) {
    result.CI = 'true'
    result.DEBIAN_FRONTEND = 'noninteractive'
    result.GIT_PAGER = 'cat'
    result.PAGER = 'cat'
    result.GIT_TERMINAL_PROMPT = '0'
    if (!tty) {
      result.NO_COLOR = '1'
      result.FORCE_COLOR = '0'
    }
  }
  return result
}

function summarizeCommandTitle(command: string, fallback: string): string {
  const clean = command.trim().replace(/\s+/g, ' ')
  if (!clean) return fallback
  return clean.length > 36 ? `${clean.slice(0, 35)}…` : clean
}

export class TerminalSessionManager extends EventEmitter {
  private entries = new Map<string, SessionEntry>()
  private readonly forceSpawnFallback: boolean
  private readonly sandbox: ProcessSandbox
  private logDir: string | null = null
  private logQueues = new Map<string, {
    filePath: string
    text: string
    dropped: boolean
    timer?: NodeJS.Timeout
    writing?: Promise<void>
  }>()

  constructor(options?: { forceSpawnFallback?: boolean; logDir?: string; sandbox?: ProcessSandbox }) {
    super()
    this.setMaxListeners(0)
    this.forceSpawnFallback = Boolean(options?.forceSpawnFallback)
    this.sandbox = options?.sandbox ?? processSandbox
    if (options?.logDir) this.logDir = options.logDir
  }

  setLogDirectory(dir: string): void {
    this.logDir = dir
  }

  private aiLogPath(sessionId: string, workspace?: string): string | null {
    if (!this.logDir || !sessionId) return null
    const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
    if (workspace?.trim()) {
      const wsHash = createHash('sha1').update(path.resolve(workspace)).digest('hex').slice(0, 10)
      return path.join(this.logDir, `${safe}--${wsHash}.log`)
    }
    return path.join(this.logDir, `${safe}.log`)
  }

  private aiLogQueueKey(owner: TerminalOwner): string {
    return `${owner.sessionId}::${path.resolve(owner.workspace || '')}`
  }

  private appendAiLog(owner: TerminalOwner, chunk: string): void {
    const filePath = this.aiLogPath(owner.sessionId, owner.workspace)
    if (!filePath || !chunk) return
    const queueKey = this.aiLogQueueKey(owner)
    const pending = this.logQueues.get(queueKey) ?? { filePath, text: '', dropped: false }
    this.logQueues.set(queueKey, pending)
    pending.text += chunk
    if (pending.text.length > 256 * 1024) {
      pending.text = pending.text.slice(-256 * 1024).replace(/^[\uDC00-\uDFFF]/u, '')
      pending.dropped = true
    }
    if (!pending.timer && !pending.writing) {
      pending.timer = setTimeout(() => { void this.flushAiLog(queueKey) }, 50)
      pending.timer.unref?.()
    }
  }

  private async flushAiLog(key: string): Promise<void> {
    const pending = this.logQueues.get(key)
    if (!pending) return
    clearTimeout(pending.timer)
    pending.timer = undefined
    while (pending.writing || pending.text) {
      if (pending.writing) {
        await pending.writing
        continue
      }
      const text = (pending.dropped ? '[Часть вывода пропущена]\n' : '') + pending.text
      pending.text = ''
      pending.dropped = false
      pending.writing = (async () => {
        await fs.mkdir(path.dirname(pending.filePath), { recursive: true })
        await fs.appendFile(pending.filePath, text, 'utf8')
        const stat = await fs.stat(pending.filePath)
        if (stat.size > 2 * 1024 * 1024) {
          const content = await fs.readFile(pending.filePath)
          let start = content.length - 1024 * 1024
          while ((content[start] & 0xC0) === 0x80) start++
          await fs.writeFile(pending.filePath, content.subarray(start))
        }
      })().catch(() => {
        pending.dropped = true
      }).finally(() => { pending.writing = undefined })
      await pending.writing
    }
    if (!pending.dropped && this.logQueues.get(key) === pending) this.logQueues.delete(key)
  }

  async getAiLog(sessionId: string, workspace?: string): Promise<string> {
    if (workspace?.trim()) {
      await this.flushAiLog(`${sessionId}::${path.resolve(workspace)}`)
      const scopedPath = this.aiLogPath(sessionId, workspace)
      if (scopedPath) {
        try {
          return await fs.readFile(scopedPath, 'utf8')
        } catch { /* fall through to legacy or memory */ }
      }
    } else {
      await Promise.all([...this.logQueues.keys()]
        .filter(key => key === sessionId || key.startsWith(`${sessionId}::`))
        .map(key => this.flushAiLog(key)))
      if (this.logDir) {
        try {
          const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
          const entries = await fs.readdir(this.logDir)
          const match = entries.find((f) => f === `${safe}.log` || f.startsWith(`${safe}--`))
          if (match) {
            return await fs.readFile(path.join(this.logDir, match), 'utf8')
          }
        } catch { /* fall through */ }
      }
    }
    const legacyPath = this.aiLogPath(sessionId)
    if (legacyPath) {
      try {
        return await fs.readFile(legacyPath, 'utf8')
      } catch {
        // Fall back to in-memory buffers if file doesn't exist yet
      }
    }
    const resolvedWs = workspace?.trim() ? path.resolve(workspace) : null
    return [...this.entries.values()]
      .filter((e) => e.origin === 'ai' && e.owner.sessionId === sessionId && (!resolvedWs || path.resolve(e.owner.workspace) === resolvedWs))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((e) => e.rawBuffer)
      .join('')
  }

  private sameOwner(a: TerminalOwner, b: TerminalOwner): boolean {
    return (
      a.senderId === b.senderId &&
      a.sessionId === b.sessionId &&
      path.resolve(a.workspace) === path.resolve(b.workspace)
    )
  }

  private getEntry(owner: TerminalOwner, id: string): SessionEntry {
    const clean = id.trim()
    const exact = this.entries.get(clean)
    if (exact && this.sameOwner(owner, exact.owner)) return exact

    if (clean.length >= 4) {
      const lower = clean.toLowerCase()
      const matches = [...this.entries.values()].filter(
        (e) => this.sameOwner(owner, e.owner) && e.id.toLowerCase().startsWith(lower)
      )
      if (matches.length === 1) return matches[0]
      if (matches.length > 1) {
        throw new Error(`Префикс ID терминала '${clean}' неоднозначен (${matches.map(m => m.id.slice(0, 8)).join(', ')}).`)
      }
    }

    const active = [...this.entries.values()]
      .filter((e) => this.sameOwner(owner, e.owner) && isTerminalLive(e.status))
      .map((e) => e.id.slice(0, 8))
    const hint = active.length > 0 ? ` Активные: ${active.join(', ')}.` : ''
    throw new Error(`Терминальная сессия '${clean}' не найдена в текущем чате и рабочей папке.${hint}`)
  }

  getSummary(owner: TerminalOwner, id: string): TerminalSessionSummary {
    return this.toSummary(this.getEntry(owner, id))
  }

  /** Read without consuming the output cursor. Undefined means still running, null means stopped or gone. */
  getCommandExitCode(owner: TerminalOwner, id: string, commandId: string): number | undefined | null {
    const entry = this.entries.get(id)
    if (!entry || !this.sameOwner(owner, entry.owner)) return null
    if ((entry.commandId ?? entry.id) !== commandId) {
      return entry.previousCommand?.id === commandId ? entry.previousCommand.exitCode : null
    }
    if (entry.commandExitCode !== undefined) return entry.commandExitCode
    if (entry.endedAt === undefined) return undefined
    return entry.status === 'exited' ? entry.exitCode : null
  }

  private toSummary(entry: SessionEntry): TerminalSessionSummary {
    return {
      id: entry.id,
      origin: entry.origin,
      ...(entry.background ? { background: true } : {}),
      ...(entry.sandboxProfile ? { sandboxProfile: entry.sandboxProfile } : {}),
      ...(entry.sandboxNetwork ? { sandboxNetwork: entry.sandboxNetwork } : {}),
      title: entry.title,
      command: entry.command,
      cwd: entry.cwd,
      shell: entry.shell,
      tty: entry.tty,
      status: entry.status,
      exitCode: entry.exitCode,
      signal: entry.signal,
      startedAt: entry.startedAt,
      ...(entry.endedAt !== undefined ? { endedAt: entry.endedAt } : {}),
      ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {})
    }
  }

  private emitTerminalEvent(owner: TerminalOwner, event: TerminalEvent): void {
    this.emit('terminal_event', owner, event)
  }

  private emitState(entry: SessionEntry): void {
    this.emitTerminalEvent(entry.owner, {
      type: 'session_state',
      terminalId: entry.id,
      status: entry.status,
      exitCode: entry.exitCode,
      signal: entry.signal,
      endedAt: entry.endedAt,
      background: entry.background
    })
  }

  private prune(): void {
    const now = Date.now()
    for (const [id, entry] of this.entries) {
      if (entry.endedAt && now - entry.endedAt > RETENTION_MS) {
        this.entries.delete(id)
        this.emitTerminalEvent(entry.owner, { type: 'session_closed', terminalId: id })
      }
    }
    const ended = [...this.entries.values()]
      .filter((e) => e.endedAt !== undefined)
      .sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0))
    for (const entry of ended.slice(0, Math.max(0, ended.length - MAX_RETAINED_ENDED))) {
      this.entries.delete(entry.id)
      this.emitTerminalEvent(entry.owner, { type: 'session_closed', terminalId: entry.id })
    }
  }

  private checkLimits(owner: TerminalOwner): void {
    this.prune()
    const live = [...this.entries.values()].filter((e) => !e.endedAt)
    if (live.length >= MAX_LIVE_GLOBAL || live.filter((e) => this.sameOwner(e.owner, owner)).length >= MAX_LIVE_PER_OWNER) {
      throw new Error('Достигнут лимит активных терминальных сессий. Закройте неиспользуемые терминалы.')
    }
  }

  private filterSentinelChunk(entry: SessionEntry, incoming: string): string {
    const cleanedOsc = incoming.replace(OSC_633_RE, '')
    if (!entry.activeSentinel && !entry.sentinelPartial && !entry.inSentinelEcho) return cleanedOsc
    const combined = (entry.sentinelPartial ?? '') + cleanedOsc
    entry.sentinelPartial = undefined

    const lines = combined.split(/(\r?\n)/)
    let out = ''
    for (let i = 0; i < lines.length; i += 2) {
      const text = lines[i]
      const eol = lines[i + 1] ?? ''
      if (!eol && text && i === lines.length - 1) {
        if (
          text.length < 8192 &&
          (entry.inSentinelEcho || (entry.activeSentinel && PARTIAL_DONE_RE.test(text)) ||
            /(?:__zr\s+'|__ZDONE_|\$global:LASTEXITCODE=0;|\$__ok=\$true|\$__zc\s*=|Write-Host\s*\("__ZDONE_)/i.test(text))
        ) {
          entry.sentinelPartial = text
          break
        }
      }
      const cleanLine = text
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .trim()
      const waiter = entry.activeSentinel
      if (entry.inSentinelEcho) {
        if (waiter && (cleanLine.endsWith(`'${waiter.token}'`) || cleanLine.includes('__ZDONE_'))) {
          entry.inSentinelEcho = false
        } else if (!cleanLine.includes('__ZDONE_')) {
          continue
        }
      }
      if (/^__zr\s+'/i.test(cleanLine) || /^PS [^>]*>\s*__zr\s+'/i.test(cleanLine)) {
        if (!waiter || !cleanLine.endsWith(`'${waiter.token}'`)) {
          entry.inSentinelEcho = true
        }
        continue
      }
      if (waiter) {
        const doneRe = new RegExp(`__ZDONE_${waiter.token}:(-?\\d+):([^\\r\\n]+?)__`)
        const m = doneRe.exec(cleanLine)
        if (m && !cleanLine.includes('Write-Host ("__ZDONE_')) {
          // A command may have written its last bytes without a line break.
          if (m.index > 0) out += cleanLine.slice(0, m.index) + eol
          entry.inSentinelEcho = false
          const parsedCode = Number(m[1])
          const nextCwd = m[2]?.trim() || undefined
          entry.activeSentinel = undefined
          entry.busy = false
          entry.commandExitCode = parsedCode
          entry.background = false
          entry.events.emit('command_complete')
          if (nextCwd) entry.cwd = nextCwd
          waiter.resolve({
            exitCode: Number.isFinite(parsedCode) ? parsedCode : 0,
            ...(nextCwd ? { cwd: nextCwd } : {})
          })
          continue
        }
      }
      if (/(?:__ZDONE_|\$global:LASTEXITCODE=0;\s*\$__ok=\$true|\$global:LASTEXITCODE\s*=\s*0|\$__zc\s*=\s*if)/.test(cleanLine)) {
        continue
      }
      out += text + eol
    }
    return out
  }

  private appendRaw(entry: SessionEntry, rawChunk: string): void {
    if (!rawChunk) return
    const filtered = this.filterSentinelChunk(entry, rawChunk)
    if (!filtered) return
    // Scrub tokens/passwords at ingestion so secrets never hit rawBuffer, disk logs, or IPC history unless explicitly disabled.
    const chunk = entry.redactSecrets === false ? filtered : redactTerminalSecrets(filtered)
    entry.rawBuffer += chunk
    if (entry.rawBuffer.length > MAX_RAW_BUFFER) {
      const drop = entry.rawBuffer.length - MAX_RAW_BUFFER
      entry.rawBuffer = entry.rawBuffer.slice(drop)
      entry.rawOffset += drop
    }
    if (entry.origin === 'ai') {
      this.appendAiLog(entry.owner, chunk)
    }
    const cursor = entry.rawOffset + entry.rawBuffer.length
    entry.events.emit('data', chunk)
    this.emitTerminalEvent(entry.owner, {
      type: 'session_output',
      terminalId: entry.id,
      chunk,
      cursor
    })
  }

  private finalizeEntry(
    entry: SessionEntry,
    status: TerminalSessionStatus,
    exitCode: number | null,
    signal: string | null
  ): void {
    if (entry.endedAt !== undefined) return
    if (entry.closeFallbackTimer) {
      clearTimeout(entry.closeFallbackTimer)
      entry.closeFallbackTimer = undefined
    }
    entry.exitSeen = true
    entry.status = status
    entry.exitCode = exitCode
    entry.signal = signal
    entry.endedAt = Date.now()
    if (entry.sandboxCleanup && !entry.cleanupPromise) {
      entry.cleanupPromise = entry.sandboxCleanup().catch(() => {})
    }
    if (entry.origin === 'ai') {
      const footer = `\x1b[2m[код ${exitCode ?? -1}]\x1b[0m\r\n\r\n`
      entry.rawBuffer += footer
      this.appendAiLog(entry.owner, footer)
      this.emitTerminalEvent(entry.owner, {
        type: 'session_output',
        terminalId: entry.id,
        chunk: footer,
        cursor: entry.rawOffset + entry.rawBuffer.length
      })
    }
    entry.events.emit('end')
    this.emitState(entry)
    this.prune()
  }

  private spawnBackend(
    entry: SessionEntry,
    shell: string,
    args: string[] | string,
    env: Record<string, string>,
    cols: number,
    rows: number,
    preferPty: boolean
  ): void {
    const ptyMod = !this.forceSpawnFallback && preferPty ? loadNodePty() : null
    if (ptyMod) {
      try {
        const ptyProc = ptyMod.spawn(shell, args, {
          name: env.TERM || 'xterm-256color',
          cols,
          rows,
          cwd: entry.cwd,
          env
        })
        entry.pty = ptyProc
        entry.tty = true
        entry.status = 'running'
        ptyProc.onData((data) => this.appendRaw(entry, data))
        ptyProc.onExit(({ exitCode, signal }) => {
          const finalStatus: TerminalSessionStatus = entry.stopping ? 'stopped' : 'exited'
          this.finalizeEntry(entry, finalStatus, exitCode ?? null, signal ? String(signal) : null)
        })
        this.emitState(entry)
        return
      } catch {
        // Fall through to child_process.spawn
      }
    }

    const isWin = process.platform === 'win32'
    const onSpawnError = (error: Error): void => {
      this.appendRaw(entry, `\r\nОшибка запуска: ${error.message}\r\n`)
      this.finalizeEntry(entry, 'failed', -1, null)
    }
    let child: ChildProcess
    try {
      // Without a PTY fish otherwise buffers the entire script until EOF.
      // Keep the selected shell and sandbox wrapper. Only change the interactive
      // fallback, never one-shot commands or an explicitly supplied startup script.
      const pipeArgs = typeof args === 'string' ? [args] : args
      const fishPipe = entry.shellKind === 'fish' && (entry.reusable || entry.origin === 'user') &&
        !pipeArgs.includes('-c') && !pipeArgs.includes('--command')
      child = spawn(shell, fishPipe ? [...pipeArgs, '-c', 'while read --local --line __zipply_line; eval "$__zipply_line"; end'] : pipeArgs, {
        cwd: entry.cwd,
        env,
        detached: !isWin,
        windowsHide: true,
        windowsVerbatimArguments: typeof args === 'string',
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (error) {
      onSpawnError(error instanceof Error ? error : new Error(String(error)))
      return
    }
    entry.child = child
    entry.tty = false

    // The shell can close its pipes between the writable check and a write (EPIPE).
    const onPipeError = (error: Error): void => {
      if (!entry.endedAt && !entry.stopping) this.appendRaw(entry, `\r\nОшибка связи с терминалом: ${error.message}\r\n`)
    }
    child.stdin?.on('error', onPipeError)

    const wireStream = (stream: NodeJS.ReadableStream | null): void => {
      if (!stream) return
      const decoder = new StringDecoder('utf8')
      stream.on('error', onPipeError)
      stream.on('data', (buf: Buffer) => this.appendRaw(entry, decoder.write(buf)))
      stream.on('end', () => {
        const rest = decoder.end()
        if (rest) this.appendRaw(entry, rest)
      })
    }
    wireStream(child.stdout)
    wireStream(child.stderr)

    child.on('spawn', () => {
      if (!entry.endedAt) {
        entry.status = 'running'
        this.emitState(entry)
      }
    })
    child.on('error', onSpawnError)
    child.on('exit', (code, signal) => {
      entry.exitSeen = true
      entry.exitCode = code
      entry.signal = signal
      // Guard against orphaned children holding stdio handles open forever
      if (!entry.endedAt && !entry.closeFallbackTimer) {
        entry.closeFallbackTimer = setTimeout(() => {
          if (!entry.endedAt) {
            const finalStatus: TerminalSessionStatus = entry.stopping ? 'stopped' : 'exited'
            this.finalizeEntry(entry, finalStatus, code, signal)
          }
        }, 500)
      }
    })
    child.on('close', (code, signal) => {
      if (entry.status !== 'failed') {
        const finalStatus: TerminalSessionStatus = entry.stopping ? 'stopped' : 'exited'
        this.finalizeEntry(entry, finalStatus, code, signal)
      }
    })
  }

  async startCommand(options: StartCommandOptions): Promise<CommandStepResult> {
    this.checkLimits(options.owner)
    const selectedShell = resolveTerminalShell(options.shellPreference)
    const { shell, name } = selectedShell
    const yieldTimeMs = options.background ? 0 : Math.max(0, Math.min(60000, options.yieldTimeMs ?? 5000))
    const preferPty = options.tty === true
    const cols = options.cols ?? 120
    const rows = options.rows ?? 32
    const sandboxPolicy: SandboxPolicy = options.sandbox ?? {
      profile: 'workspace-write',
      network: 'off',
      writableRoots: [path.resolve(options.owner.workspace || options.cwd)]
    }
    const baseEnv = sanitizeEnv(process.env, preferPty, true)
    applyDependencyEnvironment(baseEnv, options.dependencyPaths)
    if (selectedShell.kind === 'cmd') baseEnv[CMD_SOURCE_ENV] = options.command
    const rawArgs = commandShellArgs(selectedShell, options.command)
    const prepared = await this.sandbox.prepareSpawn({
      shell,
      args: rawArgs,
      cwd: options.cwd,
      workspaceRoot: options.owner.workspace || options.cwd,
      env: baseEnv,
      policy: sandboxPolicy
    })
    try {
      if (options.abortSignal?.aborted) throw new Error('Команда отменена пользователем.')
      this.checkLimits(options.owner)
    } catch (error) {
      await prepared.cleanup?.().catch(() => {})
      throw error
    }
    const effectivePty = prepared.sandboxed ? false : preferPty

    const entry: SessionEntry = {
      id: randomUUID(),
      owner: options.owner,
      requestId: options.requestId,
      toolCallId: options.toolCallId,
      origin: 'ai',
      background: options.background === true,
      sandboxProfile: sandboxPolicy.profile,
      sandboxNetwork: sandboxPolicy.network,
      sandboxRootsKey: sandboxRootsKey(sandboxPolicy.writableRoots),
      redactSecrets: options.redactSecrets !== false,
      title: options.title?.trim().replace(/\s+/g, ' ').slice(0, 72) || summarizeCommandTitle(options.command, name),
      command: options.command,
      cwd: options.cwd,
      shell: name,
      tty: effectivePty,
      status: 'starting',
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      rawBuffer: '',
      rawOffset: 0,
      llmCursor: 0,
      sandboxCleanup: prepared.cleanup,
      events: new EventEmitter(),
      stopping: false,
      exitSeen: false
    }
    entry.events.setMaxListeners(0)
    this.entries.set(entry.id, entry)
    const summary = this.toSummary(entry)
    this.emitTerminalEvent(entry.owner, { type: 'session_created', session: summary })
    options.onSession?.(summary)

    // Emit command banner into raw buffer so xterm shows what the AI ran
    this.appendRaw(entry, `\x1b[2m$ ${options.command}\x1b[0m\r\n`)
    const bannerEnd = entry.rawOffset + entry.rawBuffer.length
    entry.llmCursor = bannerEnd

    this.spawnBackend(entry, prepared.command, prepared.windowsCommandLine ?? prepared.args, prepared.env, cols, rows, effectivePty)

    const onDataForward = (chunk: string): void => {
      options.onOutput?.(normalizeTerminalText(chunk, { redactSecrets: entry.redactSecrets }))
    }
    if (options.onOutput) entry.events.on('data', onDataForward)

    try {
      await this.waitForYield(entry, yieldTimeMs, false, options.abortSignal)
    } catch (err) {
      if (options.abortSignal?.aborted) {
        await this.sendSignal(options.owner, entry.id, 'SIGKILL').catch(() => {})
      }
      throw err
    } finally {
      if (options.onOutput) entry.events.removeListener('data', onDataForward)
    }

    if (options.autoBackground && !entry.background && isTerminalLive(entry.status)) {
      entry.background = true
      this.emitState(entry)
    }
    const isErr = entry.exitCode !== null && entry.exitCode !== 0
    return await this.collectLlmOutput(entry, undefined, options.maxLines, options.maxChars, isErr)
  }

  async startInteractiveShell(
    owner: TerminalOwner,
    cwd: string,
    cols = 100,
    rows = 28,
    shellPreference?: TerminalShellPreference,
    launchOptions?: TerminalLaunchOptions
  ): Promise<TerminalSessionSnapshot> {
    this.checkLimits(owner)
    const effectiveCwd = launchOptions?.cwdMode === 'home' ? os.homedir() : cwd
    const selectedShell = resolveTerminalShell(shellPreference, launchOptions?.customShellPath)
    const { shell, name } = selectedShell
    const entry: SessionEntry = {
      id: randomUUID(),
      owner,
      origin: 'user',
      shellKind: selectedShell.kind,
      title: name,
      command: '',
      cwd: effectiveCwd,
      shell: name,
      tty: true,
      status: 'starting',
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      rawBuffer: '',
      rawOffset: 0,
      llmCursor: 0,
      events: new EventEmitter(),
      stopping: false,
      exitSeen: false
    }
    entry.events.setMaxListeners(0)
    this.entries.set(entry.id, entry)
    this.emitTerminalEvent(entry.owner, { type: 'session_created', session: this.toSummary(entry) })

    const env = sanitizeEnv(process.env, true, false)
    const args = interactiveShellArgs(selectedShell, false, {
      loadProfile: launchOptions?.loadProfile,
      extraArgs: parseShellArgs(launchOptions?.shellArgs)
    })
    this.spawnBackend(entry, shell, args, env, cols, rows, true)

    return this.attach(owner, entry.id)
  }

  async openAiShell(options: {
    owner: TerminalOwner
    cwd: string
    requestId?: string
    toolCallId?: string
    shellPreference?: TerminalShellPreference
    title?: string
    initialCommand?: string
    cols?: number
    rows?: number
    yieldTimeMs?: number
    maxLines?: number
    maxChars?: number
    dependencyPaths?: string[]
    sandbox?: SandboxPolicy
    redactSecrets?: boolean
    abortSignal?: AbortSignal
    onSession?: (session: TerminalSessionSummary) => void
  }): Promise<CommandStepResult> {
    this.checkLimits(options.owner)
    const selectedShell = resolveTerminalShell(options.shellPreference)
    const { shell, name } = selectedShell
    const cols = options.cols ?? 120
    const rows = options.rows ?? 32
    const sandboxPolicy: SandboxPolicy = options.sandbox ?? {
      profile: 'workspace-write',
      network: 'off',
      writableRoots: [path.resolve(options.owner.workspace || options.cwd)]
    }
    const baseEnv = sanitizeEnv(process.env, true, true)
    // The AI session has no terminal emulator to answer fish 4's device
    // queries. Keep user terminals untouched and avoid a 10 s startup stall.
    if (selectedShell.kind === 'fish') baseEnv.TERM = 'dumb'
    applyDependencyEnvironment(baseEnv, options.dependencyPaths)
    const args = interactiveShellArgs(selectedShell, true)
    const prepared = await this.sandbox.prepareSpawn({
      shell,
      args,
      cwd: options.cwd,
      workspaceRoot: options.owner.workspace || options.cwd,
      env: baseEnv,
      policy: sandboxPolicy
    })
    try {
      if (options.abortSignal?.aborted) throw new Error('Операция отменена пользователем.')
      this.checkLimits(options.owner)
    } catch (error) {
      await prepared.cleanup?.().catch(() => {})
      throw error
    }

    const entry: SessionEntry = {
      id: randomUUID(),
      owner: options.owner,
      requestId: options.requestId,
      toolCallId: options.toolCallId,
      origin: 'ai',
      background: false,
      reusable: true,
      busy: false,
      shellKind: selectedShell.kind,
      sandboxProfile: sandboxPolicy.profile,
      sandboxNetwork: sandboxPolicy.network,
      sandboxRootsKey: sandboxRootsKey(sandboxPolicy.writableRoots),
      redactSecrets: options.redactSecrets !== false,
      title: options.title?.trim().replace(/\s+/g, ' ').slice(0, 72) || name,
      command: options.initialCommand || name,
      cwd: options.cwd,
      shell: name,
      tty: !prepared.sandboxed,
      status: 'starting',
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      rawBuffer: '',
      rawOffset: 0,
      llmCursor: 0,
      sandboxCleanup: prepared.cleanup,
      events: new EventEmitter(),
      stopping: false,
      exitSeen: false
    }
    entry.events.setMaxListeners(0)
    this.entries.set(entry.id, entry)
    const summary = this.toSummary(entry)
    this.emitTerminalEvent(entry.owner, { type: 'session_created', session: summary })
    options.onSession?.(summary)

    this.spawnBackend(entry, prepared.command, prepared.args, prepared.env, cols, rows, !prepared.sandboxed)

    if (options.initialCommand) {
      await this.waitForShellReady(entry, 2200, options.abortSignal)
      if (options.abortSignal?.aborted) {
        await this.sendSignal(options.owner, entry.id, 'SIGKILL').catch(() => {})
        throw new Error('Операция отменена пользователем.')
      }
      return await this.runInSession(
        options.owner,
        entry.id,
        options.initialCommand,
        {
          yieldTimeMs: options.yieldTimeMs ?? 5000,
          maxLines: options.maxLines,
          maxChars: options.maxChars
        },
        options.abortSignal
      )
    }
    await this.waitForShellReady(entry, Math.min(options.yieldTimeMs ?? 600, 2200), options.abortSignal)
    return await this.collectLlmOutput(entry, undefined, options.maxLines, options.maxChars)
  }

  private waitForShellReady(entry: SessionEntry, timeoutMs: number, abortSignal?: AbortSignal): Promise<void> {
    if (entry.endedAt || entry.exitSeen || (entry.shellKind === 'fish' && !entry.pty)) return Promise.resolve()
    const checkPromptReady = (): boolean => {
      const stripped = entry.rawBuffer.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      return /(?:PS\s+[^>]*>|>\s*|\$\s*|#\s*)$/m.test(stripped)
    }
    if (checkPromptReady()) return Promise.resolve()

    return new Promise<void>((resolve) => {
      let settleTimer: NodeJS.Timeout | undefined
      const done = (): void => {
        clearTimeout(maxTimer)
        if (settleTimer) clearTimeout(settleTimer)
        entry.events.removeListener('data', onData)
        entry.events.removeListener('end', done)
        abortSignal?.removeEventListener('abort', done)
        resolve()
      }
      const onData = (): void => {
        if (checkPromptReady()) {
          if (settleTimer) clearTimeout(settleTimer)
          settleTimer = setTimeout(done, 40)
        }
      }
      const maxTimer = setTimeout(done, timeoutMs)
      entry.events.on('data', onData)
      entry.events.once('end', done)
      abortSignal?.addEventListener('abort', done, { once: true })
    })
  }

  findReusableAiSession(owner: TerminalOwner, sandbox?: SandboxPolicy): TerminalSessionSummary | undefined {
    this.prune()
    const candidate = [...this.entries.values()].find(
      (e) =>
        this.sameOwner(owner, e.owner) &&
        e.origin === 'ai' &&
        e.reusable &&
        !e.busy &&
        isTerminalLive(e.status) &&
        sandboxMatches(e, sandbox)
    )
    return candidate ? this.toSummary(candidate) : undefined
  }

  private buildSentinelCommand(
    kind: 'powershell' | 'cmd' | 'posix' | 'fish',
    command: string,
    token: string,
    usePty: boolean
  ): string {
    const clean = command.replace(/[\r\n]+$/g, '')
    const eol = usePty ? '\r' : (process.platform === 'win32' ? '\r\n' : '\n')
    if (kind === 'powershell') {
      const b64 = Buffer.from(clean, 'utf8').toString('base64')
      return `__zr '${b64}' '${token}'${eol}`
    }
    if (kind === 'cmd') {
      const single = clean.replace(/\r?\n/g, ' & ')
      return `${single} & echo __ZDONE_${token}:%ERRORLEVEL%:%CD%__${eol}`
    }
    if (kind === 'fish') {
      const marker = `printf '\\n__ZDONE_%s:%s:%s__\\n' "${token}" "$status" "$PWD"`
      if (usePty) return `${clean}\r${marker}\r`
      // The pipe reader consumes one physical line. Quote the command as one
      // literal fish argument, including newlines, so a syntax error still
      // reaches the status marker and stdin remains available to the command.
      const literal = clean.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r\n?|\n/g, "'\\n'")
      return `eval '${literal}'; ${marker}\n`
    }
    const lf = usePty ? '\r' : '\n'
    return `${clean}${lf}printf '\\n__ZDONE_%s:%s:%s__\\n' "${token}" "$?" "$PWD"${lf}`
  }

  async runInSession(
    owner: TerminalOwner,
    id: string,
    command: string,
    options?: {
      cwd?: string
      yieldTimeMs?: number
      maxLines?: number
      maxChars?: number
      reusedSession?: boolean
      redactSecrets?: boolean
    },
    abortSignal?: AbortSignal
  ): Promise<CommandStepResult> {
    const entry = this.getEntry(owner, id)
    if (entry.origin === 'user') {
      throw new Error('Нельзя выполнять команды в терминале пользователя.')
    }
    if (entry.endedAt || entry.exitSeen || !isTerminalLive(entry.status)) {
      throw new Error(`Терминал ${entry.id.slice(0, 8)} уже завершён.`)
    }
    if (!entry.reusable) {
      throw new Error('В этом терминале запущен отдельный процесс. Для новой команды используйте run без id, для ввода в процесс — write.')
    }
    if (entry.busy) {
      throw new Error(`Терминал ${entry.id.slice(0, 8)} сейчас занят выполнением предыдущей команды.`)
    }
    if (abortSignal?.aborted) {
      throw new Error('Операция отменена пользователем.')
    }

    if (options?.redactSecrets !== undefined) {
      entry.redactSecrets = options.redactSecrets !== false
    }
    const yieldTimeMs = Math.max(0, Math.min(30000, options?.yieldTimeMs ?? 5000))
    const kind = entry.shellKind ?? resolveTerminalShell('auto').kind
    const token = randomUUID().slice(0, 6)
    const effectiveCmd = options?.cwd && path.resolve(options.cwd) !== path.resolve(entry.cwd)
      ? (kind === 'powershell'
          ? `Set-Location -LiteralPath '${options.cwd.replace(/'/g, "''")}'; ${command}`
          : kind === 'cmd'
            ? `cd /d "${options.cwd}" && ${command}`
            : `cd '${options.cwd.replace(/'/g, "'\\''")}' && ${command}`)
      : command

    // The previous check can finish between the runner's last poll and actual shell reuse.
    if (entry.commandId && entry.commandExitCode !== undefined) {
      entry.previousCommand = { id: entry.commandId, exitCode: entry.commandExitCode }
    }
    entry.commandId = randomUUID()
    entry.commandExitCode = undefined
    entry.busy = true
    entry.background = false
    entry.command = command
    this.emitState(entry)

    // Record clean command banner into UI log while keeping LLM cursor after banner.
    const needsLeadingNl = entry.rawBuffer.length > 0 && !entry.rawBuffer.endsWith('\n')
    this.appendRaw(entry, `${needsLeadingNl ? '\r\n' : ''}\x1b[2m$ ${command}\x1b[0m\r\n`)
    entry.llmCursor = entry.rawOffset + entry.rawBuffer.length

    let finishedInfo: { exitCode: number; cwd?: string } | null = null
    let cleanupWaiter: (() => void) | undefined
    const resetAbortedState = (): void => {
      cleanupWaiter?.()
      if (entry.activeSentinel?.token === token) entry.activeSentinel = undefined
      entry.busy = false
      entry.background = false
      this.emitState(entry)
    }
    const sentinelPromise = new Promise<{ exitCode: number; cwd?: string } | null>((resolve) => {
      let promptIdleTimer: NodeJS.Timeout | undefined
      const cleanup = (): void => {
        clearTimeout(timer)
        if (promptIdleTimer) clearTimeout(promptIdleTimer)
        entry.events.removeListener('data', onData)
        entry.events.removeListener('end', onEnd)
        abortSignal?.removeEventListener('abort', onAbort)
      }
      cleanupWaiter = cleanup
      entry.activeSentinel = {
        token,
        resolve: (info) => {
          cleanup()
          resolve(info)
        }
      }
      const onData = (): void => {
        if (promptIdleTimer) {
          clearTimeout(promptIdleTimer)
          promptIdleTimer = undefined
        }
        if (yieldTimeMs <= PROMPT_IDLE_MS) return
        const startIdx = Math.max(0, Math.min(entry.llmCursor - entry.rawOffset, entry.rawBuffer.length))
        const tail = normalizeTerminalText(entry.rawBuffer.slice(Math.max(startIdx, entry.rawBuffer.length - 512))).trimEnd()
        const lastLine = tail.split('\n').pop() ?? ''
        if (lastLine && INTERACTIVE_PROMPT_RE.test(lastLine)) {
          promptIdleTimer = setTimeout(() => {
            cleanup()
            resolve(null)
          }, PROMPT_IDLE_MS)
        }
      }
      const onEnd = (): void => {
        cleanup()
        if (entry.activeSentinel?.token === token) entry.activeSentinel = undefined
        entry.busy = false
        resolve({ exitCode: entry.exitCode ?? 1 })
      }
      const onAbort = (): void => {
        if (entry.pty) {
          try {
            entry.pty.write('\x03')
          } catch {
            /* ignore */
          }
        }
        resetAbortedState()
        resolve(null)
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve(null)
      }, yieldTimeMs)

      entry.events.on('data', onData)
      entry.events.once('end', onEnd)
      abortSignal?.addEventListener('abort', onAbort, { once: true })
    })

    const payload = this.buildSentinelCommand(kind, effectiveCmd, token, Boolean(entry.pty))
    try {
      if (entry.pty) {
        entry.pty.write(payload)
      } else if (entry.child?.stdin?.writable) {
        const input = payload.replace(/\r\n|\r|\n/g, process.platform === 'win32' ? '\r\n' : '\n')
        entry.child.stdin.write(input, error => {
          // A pipe can fail asynchronously, even after the initial wait yielded.
          const waiter = entry.activeSentinel
          if (!error || waiter?.token !== token) return
          entry.reusable = false
          entry.commandExitCode = -1
          resetAbortedState()
          waiter.resolve({ exitCode: -1 })
          entry.events.emit('command_complete')
        })
      } else {
        throw new Error('Канал ввода терминала закрыт. Запустите новую команду без id.')
      }
    } catch (error) {
      entry.reusable = false
      resetAbortedState()
      throw error
    }

    if (abortSignal?.aborted) {
      resetAbortedState()
      throw new Error('Операция отменена пользователем.')
    }

    finishedInfo = await sentinelPromise
    if (abortSignal?.aborted) {
      resetAbortedState()
      throw new Error('Операция отменена пользователем.')
    }

    if (!finishedInfo && entry.busy && isTerminalLive(entry.status)) {
      entry.background = true
    }
    this.emitState(entry)

    const isErr = finishedInfo ? finishedInfo.exitCode !== 0 : (entry.exitCode !== null && entry.exitCode !== 0)
    const result = await this.collectLlmOutput(entry, undefined, options?.maxLines, options?.maxChars, isErr)
    return {
      ...result,
      commandExitCode: finishedInfo?.exitCode ?? result.commandExitCode ?? null,
      reusedSession: options?.reusedSession
    }
  }

  async readOutput(
    owner: TerminalOwner,
    id: string,
    options?: { waitMs?: number; tailLines?: number; maxLines?: number; maxChars?: number },
    abortSignal?: AbortSignal
  ): Promise<CommandStepResult> {
    const entry = this.getEntry(owner, id)
    const waitMs = Math.max(0, Math.min(15000, options?.waitMs ?? 0))
    if (!entry.endedAt && entry.commandExitCode === undefined && waitMs > 0) {
      const hasUnread = entry.rawOffset + entry.rawBuffer.length > entry.llmCursor
      if (!hasUnread) {
        await this.waitForYield(entry, waitMs, true, abortSignal)
      }
    }
    return await this.collectLlmOutput(entry, options?.tailLines, options?.maxLines, options?.maxChars)
  }

  private waitForYield(
    entry: SessionEntry,
    yieldTimeMs: number,
    useQuietWindow: boolean,
    abortSignal?: AbortSignal
  ): Promise<void> {
    if (entry.endedAt !== undefined || yieldTimeMs <= 0) return Promise.resolve()
    if (abortSignal?.aborted) return Promise.reject(new Error('Операция отменена пользователем.'))

    return new Promise<void>((resolve, reject) => {
      let quietTimer: NodeJS.Timeout | undefined
      const cleanup = (): void => {
        clearTimeout(maxTimer)
        if (quietTimer) clearTimeout(quietTimer)
        entry.events.removeListener('end', onEnd)
        entry.events.removeListener('command_complete', onEnd)
        entry.events.removeListener('data', onData)
        abortSignal?.removeEventListener('abort', onAbort)
      }
      const onEnd = (): void => {
        cleanup()
        resolve()
      }
      const onData = (): void => {
        if (!useQuietWindow) return
        if (quietTimer) clearTimeout(quietTimer)
        quietTimer = setTimeout(() => {
          cleanup()
          resolve()
        }, QUIET_WINDOW_MS)
      }
      const onAbort = (): void => {
        cleanup()
        reject(new Error('Операция отменена пользователем.'))
      }
      const maxTimer = setTimeout(() => {
        cleanup()
        resolve()
      }, yieldTimeMs)

      entry.events.once('end', onEnd)
      entry.events.once('command_complete', onEnd)
      if (useQuietWindow) entry.events.on('data', onData)
      abortSignal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async collectLlmOutput(
    entry: SessionEntry,
    tailLines?: number,
    maxLines?: number,
    maxChars?: number,
    isError?: boolean
  ): Promise<CommandStepResult> {
    const startIdx = Math.max(0, Math.min(entry.llmCursor - entry.rawOffset, entry.rawBuffer.length))
    let rawSlice = entry.rawBuffer.slice(startIdx)
    entry.llmCursor = entry.rawOffset + entry.rawBuffer.length

    if (typeof tailLines === 'number' && tailLines > 0) {
      const normalized = normalizeTerminalText(entry.rawBuffer, { redactSecrets: entry.redactSecrets })
      const lines = normalized.split('\n')
      rawSlice = lines.slice(-tailLines).join('\n')
    }

    const session = this.toSummary(entry)
    const commandId = entry.commandId ?? entry.id
    const commandExitCode = entry.commandExitCode
    const effectiveMaxLines = maxLines ?? (typeof tailLines === 'number' && tailLines > 0 ? Math.max(220, tailLines) : undefined)
    const effectiveMaxChars = maxChars ?? (typeof tailLines === 'number' && tailLines > 0 ? Math.max(16000, Math.min(34000, tailLines * 120)) : undefined)
    if (entry.cleanupPromise) {
      await entry.cleanupPromise
    }
    const formatted = await formatForLlm(rawSlice, {
      sessionId: entry.id,
      maxLines: effectiveMaxLines,
      maxChars: effectiveMaxChars,
      isError: isError ?? (entry.exitCode !== null && entry.exitCode !== 0),
      redactSecrets: entry.redactSecrets
    })
    return {
      session,
      commandId,
      commandExitCode,
      output: formatted.text,
      rawCursor: entry.rawOffset + entry.rawBuffer.length,
      truncated: formatted.truncated,
      logPath: formatted.logPath
    }
  }

  async writeInput(
    owner: TerminalOwner,
    id: string,
    chars: string,
    options?: { yieldTimeMs?: number; tailLines?: number; maxLines?: number; maxChars?: number; signal?: 'SIGINT' | 'SIGKILL' },
    abortSignal?: AbortSignal
  ): Promise<CommandStepResult> {
    const entry = this.getEntry(owner, id)
    if (options?.signal) {
      await this.sendSignal(owner, id, options.signal)
      return await this.collectLlmOutput(entry, options.tailLines, options.maxLines, options.maxChars)
    }

    if (chars && !entry.endedAt) {
      if (chars === '\u0003') {
        await this.sendSignal(owner, entry.id, 'SIGINT')
        return await this.collectLlmOutput(entry, options?.tailLines, options?.maxLines, options?.maxChars)
      }
      if (entry.pty) {
        entry.pty.write(chars)
      } else if (entry.child?.stdin && !entry.child.stdin.destroyed) {
        entry.child.stdin.write(chars.replace(/\r\n|\r/g, process.platform === 'win32' ? '\r\n' : '\n'))
      }
    }

    const yieldTimeMs = Math.max(0, Math.min(30000, options?.yieldTimeMs ?? 2000))
    if (!entry.endedAt && yieldTimeMs > 0) {
      const hasUnread = entry.rawOffset + entry.rawBuffer.length > entry.llmCursor
      if (!hasUnread || chars.length > 0) {
        await this.waitForYield(entry, yieldTimeMs, true, abortSignal)
      }
    }

    return await this.collectLlmOutput(entry, options?.tailLines, options?.maxLines, options?.maxChars)
  }

  writeUserInput(owner: TerminalOwner, id: string, chars: string): void {
    const entry = this.getEntry(owner, id)
    if (entry.endedAt) return
    if (entry.pty) {
      entry.pty.write(chars)
    } else if (entry.child?.stdin && !entry.child.stdin.destroyed) {
      entry.child.stdin.write(chars.replace(/\r\n|\r/g, process.platform === 'win32' ? '\r\n' : '\n'))
    }
  }

  resize(owner: TerminalOwner, id: string, cols: number, rows: number): void {
    const entry = this.getEntry(owner, id)
    if (entry.endedAt !== undefined || entry.exitSeen || !entry.pty) return
    const safeCols = Math.max(20, Math.min(500, Math.floor(cols)))
    const safeRows = Math.max(5, Math.min(200, Math.floor(rows)))
    try {
      entry.pty.resize(safeCols, safeRows)
    } catch {
      // Ignore resize race while exiting
    }
  }

  async sendSignal(owner: TerminalOwner, id: string, signal: 'SIGINT' | 'SIGKILL'): Promise<void> {
    const entry = this.getEntry(owner, id)
    if (entry.endedAt || entry.exitSeen) return

    if (signal === 'SIGINT') {
      if (entry.pty) {
        try {
          entry.pty.write('\x03')
        } catch {}
      } else if (entry.child?.pid) {
        try {
          if (process.platform === 'win32') {
            entry.child.kill('SIGINT')
          } else {
            process.kill(-entry.child.pid, 'SIGINT')
          }
        } catch {}
      }
      await this.waitForYield(entry, 1500, false)
      return
    }

    if (entry.stopPromise) return entry.stopPromise
    entry.stopping = true
    entry.stopPromise = new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer)
        entry.events.removeListener('end', finish)
        resolve()
      }
      const timer = setTimeout(() => {
        if (!entry.endedAt) this.finalizeEntry(entry, 'stopped', entry.exitCode, 'SIGKILL')
        finish()
      }, 3000)
      entry.events.once('end', finish)

      const pid = entry.pty?.pid ?? entry.child?.pid
      if (entry.pty) {
        try {
          entry.pty.kill()
        } catch {}
      }
      if (pid) {
        if (process.platform === 'win32') {
          try {
            const killer = spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
            const killShell = () => { try { entry.child?.kill('SIGKILL') } catch {} }
            killer.once('error', killShell)
            killer.once('exit', (code) => { if (code !== 0) killShell() })
          } catch {
            try { entry.child?.kill('SIGKILL') } catch {}
          }
        } else {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            try {
              process.kill(pid, 'SIGKILL')
            } catch {}
          }
        }
      } else {
        this.finalizeEntry(entry, 'stopped', null, 'SIGKILL')
      }
    }).finally(() => {
      entry.stopPromise = undefined
    })
    return entry.stopPromise
  }

  attach(owner: TerminalOwner, id: string): TerminalSessionSnapshot {
    const entry = this.getEntry(owner, id)
    return {
      ...this.toSummary(entry),
      rawBuffer: entry.rawBuffer,
      rawCursor: entry.rawOffset + entry.rawBuffer.length
    }
  }

  list(owner: TerminalOwner): TerminalSessionSummary[] {
    this.prune()
    return [...this.entries.values()]
      .filter((e) => this.sameOwner(e.owner, owner))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((e) => this.toSummary(e))
  }

  async close(owner: TerminalOwner, id: string): Promise<void> {
    const entry = this.getEntry(owner, id)
    if (!entry.endedAt) {
      await this.sendSignal(owner, id, 'SIGKILL')
    }
    this.entries.delete(id)
    this.emitTerminalEvent(entry.owner, { type: 'session_closed', terminalId: id })
  }

  async stopRequest(senderId: number, requestId: string): Promise<void> {
    const targets = [...this.entries.values()].filter(
      (e) => e.owner.senderId === senderId && e.requestId === requestId && !e.endedAt
    )
    await Promise.allSettled(targets.map((e) => this.sendSignal(e.owner, e.id, 'SIGKILL')))
  }

  async stopSession(senderId: number, sessionId: string): Promise<void> {
    const targets = [...this.entries.values()].filter(
      (e) => e.owner.senderId === senderId && e.owner.sessionId === sessionId
    )
    await Promise.allSettled(targets.map((e) => this.close(e.owner, e.id)))
  }

  async stopSender(senderId: number): Promise<void> {
    const targets = [...this.entries.values()].filter((e) => e.owner.senderId === senderId)
    await Promise.allSettled(targets.map((e) => this.close(e.owner, e.id)))
  }

  async shutdown(): Promise<void> {
    const targets = [...this.entries.values()].filter((e) => !e.endedAt)
    await Promise.allSettled(targets.map((e) => this.sendSignal(e.owner, e.id, 'SIGKILL')))
    const cleanups = [...this.entries.values()].map((e) => e.cleanupPromise).filter(Boolean)
    await Promise.allSettled(cleanups)
    await Promise.allSettled([...this.logQueues.keys()].map(key => this.flushAiLog(key)))
    this.logQueues.clear()
    this.entries.clear()
  }
}

export const terminalSessionManager = new TerminalSessionManager()
