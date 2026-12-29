import * as path from 'path'
import type { Blackboard } from './Blackboard'
import { inspectWorkspacePath } from './agentWorkspacePath'
import type { ToolResult } from './ToolBase'
import { ACCESS_CHANGED, captureAccess } from './RunAccess'
import type { ChatConfig } from '../services/chat/types'
import { writerConflict } from './TeamExecution'

const tails = new Map<string, Promise<void>>()
const key = (p: string): string => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)

/** Serialize mutations by canonical path across agents and chats. */
export async function withFileMutationLock(board: Blackboard, targets: string[], run: () => Promise<ToolResult>): Promise<ToolResult> {
  const config = board.getArtifact<ChatConfig>('config')
  const access = captureAccess(config)
  const paths = [...new Set(await Promise.all(targets.map(async p => key((await inspectWorkspacePath(board, p)).actualPath))))].sort()
  const hashes = board.getArtifact('readFileHashes') as Map<string, string> | undefined
  const expected = paths.map(p => hashes?.get(p))
  const previous = paths.map(p => tails.get(p)).filter((p): p is Promise<void> => Boolean(p))
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  for (const p of paths) tails.set(p, done)
  try {
    await Promise.all(previous)
    const conflict = await writerConflict(config, paths)
    if (conflict) return { error: true, formattedContent: conflict }
    await board.getArtifact<(targets: string[]) => Promise<void>>('recheckWriteRules')?.(paths)
    if (!access.canWrite() || board.getArtifact('planMode')) {
      return { error: true, formattedContent: ACCESS_CHANGED }
    }
    const current = board.getArtifact('readFileHashes') as Map<string, string> | undefined
    if (paths.some((p, i) => expected[i] !== current?.get(p))) {
      return { error: true, formattedContent: 'Ошибка: файл изменился во время ожидания операции. Прочитайте его заново.' }
    }
    return await run()
  } finally {
    release()
    for (const p of paths) if (tails.get(p) === done) tails.delete(p)
  }
}
