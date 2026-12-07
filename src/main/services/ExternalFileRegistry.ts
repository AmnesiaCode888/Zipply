import * as path from 'path'
import { randomUUID } from 'crypto'
import type { ExternalFileTarget } from '../../shared/workspaceFiles'

/**
 * Session-scoped registry mapping opaque tokens to user-picked external file paths,
 * isolated per WebContents sender ID.
 */
export class ExternalFileRegistry {
  static readonly MAX_PER_SENDER = 32
  private readonly bySender = new Map<number, Map<string, string>>()

  register(senderId: number, absPath: string, size: number): ExternalFileTarget {
    if (!Number.isInteger(senderId) || senderId < 0) {
      throw new Error('Некорректный идентификатор отправителя.')
    }
    if (typeof absPath !== 'string' || !absPath.trim() || absPath.includes('\0') || !path.isAbsolute(absPath)) {
      throw new Error('Некорректный путь к внешнему файлу.')
    }

    let senderMap = this.bySender.get(senderId)
    if (!senderMap) {
      senderMap = new Map<string, string>()
      this.bySender.set(senderId, senderMap)
    }

    if (senderMap.size >= ExternalFileRegistry.MAX_PER_SENDER) {
      const oldestToken = senderMap.keys().next().value
      if (oldestToken !== undefined) {
        senderMap.delete(oldestToken)
      }
    }

    const token = randomUUID()
    senderMap.set(token, absPath)
    const name = absPath.split(/[\\/]/).pop() || path.basename(absPath) || absPath
    const safeSize = Number.isFinite(size) && size >= 0 ? size : 0
    return { token, name, size: safeSize }
  }

  resolve(senderId: number, token: string): string {
    const absPath = typeof token === 'string' && token ? this.bySender.get(senderId)?.get(token) : undefined
    if (!absPath) {
      throw new Error('Внешний файл недоступен или сессия закрыта.')
    }
    return absPath
  }

  clearSender(senderId: number): void {
    this.bySender.delete(senderId)
  }
}
