import { ipcMain, shell } from 'electron'
import { requireMainFrame } from './agentIpcTypes'
import type { UserPromptStore } from '../services/UserPromptStore'
import type { UserPromptState } from '../../shared/userPrompt'

/**
 * UserPromptIpcHandler — reads, updates, and reveals the file-backed personal AI prompt.
 */
export class UserPromptIpcHandler {
  constructor(private readonly store: UserPromptStore) {}

  register(): void {
    ipcMain.handle('userPrompt:get', async (event): Promise<UserPromptState> => {
      requireMainFrame(event)
      return this.store.getState()
    })

    ipcMain.handle('userPrompt:save', async (event, content: unknown): Promise<UserPromptState> => {
      requireMainFrame(event)
      return this.store.save(content)
    })

    ipcMain.handle('userPrompt:reveal', async (event): Promise<boolean> => {
      requireMainFrame(event)
      await this.store.ensureInitialized()
      shell.showItemInFolder(this.store.getFilePath())
      return true
    })
  }
}
