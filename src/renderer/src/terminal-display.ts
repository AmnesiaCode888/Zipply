import type { ITheme } from '@xterm/xterm'
import { isTerminalLive, type TerminalEvent, type TerminalSessionSummary, type TerminalSessionSnapshot } from '../../shared/terminal'
import { terminalPalette } from './terminal-ansi'
import type { ActiveWorkspaceContext } from './services/workspaceContext'
import { workspacePathKey } from './services/workspaceContext'
import { registerExitCheck } from './window-lifecycle'

export function terminalTheme(): ITheme {
  const { scheme } = document.documentElement.dataset
  if (scheme !== 'light') return {
    background: '#00000000', foreground: '#d8d8dc', cursor: '#ececf0', cursorAccent: '#171717',
    selectionBackground: 'rgba(255,255,255,.16)', selectionInactiveBackground: 'rgba(255,255,255,.10)',
    ...terminalPalette
  }
  return {
    background: '#00000000', foreground: '#202022', cursor: '#1f1f20', cursorAccent: '#fff',
    selectionBackground: 'rgba(0,100,218,.22)', selectionInactiveBackground: 'rgba(0,50,118,.13)',
    black: '#212125', red: '#bd2e27', green: '#087536', yellow: '#945000', blue: '#005aaf',
    magenta: '#973383', cyan: '#006b74', white: '#4d4d52', brightBlack: '#62626a',
    brightRed: '#c51e20', brightGreen: '#007b2e', brightYellow: '#865408', brightBlue: '#055ebf',
    brightMagenta: '#9e2786', brightCyan: '#007077', brightWhite: '#404044'
  }
}

export function terminalState(session: TerminalSessionSummary): string {
  if (session.status === 'starting') return 'Запуск…'
  if (session.status === 'running') return session.origin === 'ai' ? 'Только чтение' : 'Работает'
  if (session.status === 'exited') return session.exitCode ? 'Код выхода ' + session.exitCode : 'Завершён'
  if (session.status === 'failed') return 'Ошибка'
  return 'Остановлен'
}

export type Output = { cursor: number; chunk: string }
export type PendingTerminal = { id: string; chunks: Output[]; length: number }
export const pendingTerminal = (id = ''): PendingTerminal => ({ id, chunks: [], length: 0 })

/** Bound the pre-attach buffer to the same rolling window as the PTY. */
export function queueOutput(pending: PendingTerminal, output: Output): void {
  const max = 512 * 1024
  const last = pending.chunks.at(-1)
  const chunk = last ? newOutput(last.cursor, output) : output.chunk
  if (!chunk) return
  if (last && last.cursor + chunk.length === output.cursor && last.chunk.length < 4096) {
    last.chunk += chunk
    last.cursor = output.cursor
  } else pending.chunks.push({ chunk, cursor: output.cursor })
  pending.length += chunk.length
  while (pending.length > max) {
    const first = pending.chunks[0]
    const removed = Math.min(first.chunk.length, pending.length - max)
    pending.length -= removed
    if (removed === first.chunk.length) pending.chunks.shift()
    else first.chunk = first.chunk.slice(removed)
  }
}

export type SessionChange = Exclude<TerminalEvent, { type: 'session_output' }>

/** A list reply describes the time the request was handled. Preserve newer
 * creations, closures and status transitions received while it was in flight. */
export function reconcileTerminals(source: TerminalSessionSummary[], changes: SessionChange[]): TerminalSessionSummary[] {
  const byId = new Map(source.map(entry => [entry.id, entry]))
  for (const change of changes) {
    if (change.type === 'session_created') byId.set(change.session.id, { ...change.session })
    else if (change.type === 'session_closed') byId.delete(change.terminalId)
    else {
      const current = byId.get(change.terminalId)
      if (!current) continue
      const { status, exitCode, signal, endedAt, background } = change
      byId.set(current.id, { ...current, status, exitCode, signal, endedAt, background })
    }
  }
  return [...byId.values()]
}

/** The events and the initial PTY snapshot can arrive in either order. The
 * cursor counts characters, so only append the previously unseen suffix. */
export function newOutput(cursor: number, event: Output): string {
  if (event.cursor <= cursor) return ''
  return event.chunk.slice(Math.max(0, event.chunk.length - (event.cursor - cursor)))
}

export function terminalReplay(snapshot: TerminalSessionSnapshot, queued: Output[]): { text: string; cursor: number } {
  let text = snapshot.rawBuffer
  let cursor = snapshot.rawCursor
  for (const chunk of queued) {
    if (chunk.cursor - chunk.chunk.length > cursor) text = ''
    text += newOutput(cursor, chunk)
    cursor = Math.max(cursor, chunk.cursor)
  }
  return { text, cursor }
}

/** A terminal view closing never terminates the underlying PTY. Keep the exit
 * warning alive until the process exits, or another view resumes ownership. */
const unattended = new Map<string, () => void>()
const ownerKey = ({ sessionId, folderPath }: ActiveWorkspaceContext): string =>
  JSON.stringify([sessionId, workspacePathKey(folderPath ?? '')])

export function resumeTerminals(context: ActiveWorkspaceContext): void {
  unattended.get(ownerKey(context))?.()
}

export function rememberTerminals(context: ActiveWorkspaceContext, sessions: TerminalSessionSummary[]): void {
  const api = window.api?.terminal
  if (!api?.onEvent) return
  const ids = new Set(sessions.filter(s => isTerminalLive(s.status)).map(s => s.id))
  if (!ids.size) return
  const key = ownerKey(context)
  resumeTerminals(context)
  const release = registerExitCheck({ risks: () => ids.size ? ['terminal'] : [] })
  const stop = api.onEvent(({ sessionId, workspace, event }) => {
    if (sessionId !== context.sessionId ||
      (workspace && context.folderPath && workspacePathKey(workspace) !== workspacePathKey(context.folderPath))) return
    if (event.type === 'session_closed' || event.type === 'session_state' && !isTerminalLive(event.status)) {
      ids.delete(event.terminalId)
      if (!ids.size) unattended.get(key)?.()
    }
  })
  unattended.set(key, () => {
    stop()
    release()
    unattended.delete(key)
  })
}
