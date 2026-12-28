import { readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { CHAT_STORAGE_KEY } from '../../shared/chatSession'
import type { StorageUsage } from '../../shared/storageUsage'

async function jsonBytes(dir: string, include: (name: string) => boolean): Promise<number> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const files = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json') && include(entry.name))
  let total = 0
  for (let i = 0; i < files.length; i += 32) {
    const sizes = await Promise.all(files.slice(i, i + 32).map(async entry => {
      try {
        const info = await lstat(join(dir, entry.name))
        return info.isFile() ? info.size : 0
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
        throw error
      }
    }))
    total += sizes.reduce((sum, size) => sum + size, 0)
  }
  return total
}

export async function readStorageUsage(userData: string): Promise<StorageUsage> {
  const legacy = CHAT_STORAGE_KEY + '.json'
  const [settingsBytes, sessions, index, migrated] = await Promise.all([
    jsonBytes(join(userData, 'storage'), name => name !== legacy),
    jsonBytes(join(userData, 'sessions'), () => true),
    jsonBytes(join(userData, 'sessions', 'index'), () => true),
    jsonBytes(join(userData, 'storage'), name => name === legacy)
  ])
  return { settingsBytes, sessionBytes: sessions + index + migrated }
}
