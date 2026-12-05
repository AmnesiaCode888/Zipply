import { isValidChatSessions } from '../../shared/chatValidation'
import type { PersistedChatSession } from '../../shared/chatSession'
import { requireMainFrame } from './agentIpcTypes'
import { ipcMain, dialog, shell, app, BrowserWindow, webContents, clipboard } from 'electron'
import * as fs from 'fs/promises'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { SessionStore } from '../services/SessionStore'
import { saveImage, readImage } from '../services/ImageUploads'
import {
  MAX_ATTACHMENT_BYTES,
  deleteUploadedFile,
  readUploadedFileBytes,
  saveAttachment,
  saveDocument
} from '../services/DocumentUploads'
import { isSafeUploadRelativePath } from '../../shared/attachments'
import { createChatArchive, restoreChatArchive } from '../services/ChatArchive'
import { getDefaultProjectsDir, getDefaultWorkspacesDir, resolveNewProjectDir, resolveSessionWorkspaceDir } from '../services/PlatformPaths'
import {
  createWorkspaceDir,
  createWorkspaceFile,
  deleteWorkspaceEntry,
  diagnoseWorkspaceFile,
  listWorkspaceFiles,
  readWorkspacePreview,
  readWorkspaceText,
  queryWorkspaceSqlite,
  renameWorkspaceEntry,
  resolveWorkspaceRevealPath,
  writeWorkspaceText
} from '../services/WorkspaceFiles'
import type { WorkspaceChangesService } from '../services/changes/WorkspaceChangesService'
import type { ScheduledTaskStore } from '../services/ScheduledTaskStore'
import { FolderWatcher } from '../services/FolderWatcher'
import { resolveInsideRoot } from '../services/changes/diffUtils'

interface SenderWatchEntry {
  refs: number
  unwatch: () => void
}

function parseDropFilesBuffer(buf: Buffer): string[] {
  if (buf.length < 20) return []
  const offset = buf.readUInt32LE(0)
  if (offset >= buf.length) return []
  const wide = buf.readUInt32LE(16) !== 0
  const raw = buf.subarray(offset).toString(wide ? 'utf16le' : 'utf8')
  const paths: string[] = []
  for (const part of raw.split('\0')) {
    const clean = part.trim()
    if (!clean) break
    paths.push(clean)
  }
  return paths
}

function readClipboardFilePaths(): string[] {
  if (process.platform === 'win32') {
    if (clipboard.has('CF_HDROP')) {
      const fromDrop = parseDropFilesBuffer(clipboard.readBuffer('CF_HDROP'))
      if (fromDrop.length) return fromDrop
    }
    if (clipboard.has('FileNameW')) {
      const raw = clipboard.readBuffer('FileNameW').toString('utf16le').split('\0')[0]?.trim()
      if (raw) return [raw]
    }
  }
  for (const format of ['text/uri-list', 'public.file-url']) {
    if (!clipboard.has(format)) continue
    const raw = clipboard.readBuffer(format).toString('utf8')
    const resolved: string[] = []
    for (const line of raw.split(/\r?\n/u)) {
      const clean = line.trim()
      if (!clean || clean.startsWith('#') || !clean.startsWith('file://')) continue
      try { resolved.push(fileURLToPath(clean)) } catch { /* ignore invalid URI */ }
    }
    if (resolved.length) return resolved
  }
  return []
}

function shouldIgnoreWorkspaceFileWatchPath(filename: string | null): boolean {
  if (!filename) return false
  const norm = filename.replace(/\\/g, '/').replace(/^\.\//, '')
  if (
    norm.startsWith('.git/objects') ||
    norm.startsWith('.git/logs') ||
    norm === '.git/index.lock'
  ) {
    return true
  }
  const base = norm.split('/').pop() || ''
  return /^\.zipply-[^/]+\.tmp$/.test(base)
}

export class WorkspaceIpcHandler {
  private sessionStore: SessionStore | null = null
  private diagnostics = new Map<number, AbortController>()
  private fileWatchers = new Map<number, Map<string, SenderWatchEntry>>()
  private changeWatchers = new Map<number, Map<string, SenderWatchEntry>>()
  private readonly filesWatcher = new FolderWatcher()
  constructor(
    sessionStore?: SessionStore,
    private readonly changes?: WorkspaceChangesService,
    private readonly scheduledTasks?: ScheduledTaskStore
  ) {
    this.sessionStore = sessionStore || null
  }

  private notifyWorkspaceChanged(folderPath: string): void {
    if (this.changes) this.changes.notifyChanged(folderPath)
    else this.filesWatcher.notifyChanged(folderPath)
  }
  private getDefaultWorkspacesDir(): string {
    return getDefaultWorkspacesDir()
  }

  register(): void {
    this.sessionStore ||= new SessionStore(app.getPath('userData'))
    ipcMain.handle('workspace:diagnostics', async (event, { folderPath, relativePath, runServer, sourceText }) => {
      const key = event.sender.id
      this.diagnostics.get(key)?.abort()
      const controller = new AbortController()
      this.diagnostics.set(key, controller)
      try { return { data: await diagnoseWorkspaceFile(folderPath, relativePath, controller.signal, runServer === true, sourceText) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
      finally { if (this.diagnostics.get(key) === controller) this.diagnostics.delete(key) }
    })
    ipcMain.on('workspace:cancelDiagnostics', event => { this.diagnostics.get(event.sender.id)?.abort() })
    ipcMain.handle('workspace:listFiles', async (_, { folderPath, relativePath }) => {
      try { return { data: await listWorkspaceFiles(folderPath, relativePath) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readText', async (_, { folderPath, relativePath }) => {
      try { return { data: await readWorkspaceText(folderPath, relativePath) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readPreview', async (_, { folderPath, relativePath }) => {
      try { return { data: await readWorkspacePreview(folderPath, relativePath) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:querySqlite', async (_, { folderPath, relativePath, query }) => {
      try { return { data: await queryWorkspaceSqlite(folderPath, relativePath, query ?? {}) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:revealFile', async (_, { folderPath, relativePath }) => {
      try {
        const target = await resolveWorkspaceRevealPath(folderPath, relativePath)
        shell.showItemInFolder(target)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:writeText', async (_, { folderPath, relativePath, expected, content, sessionId }) => {
      try {
        if (this.changes && typeof sessionId === 'string' && sessionId) {
          const abs = await resolveInsideRoot(folderPath, relativePath)
          await this.changes.capturePreEdit(sessionId, folderPath, abs, 'editor')
        }
        await writeWorkspaceText(folderPath, relativePath, expected, content)
        this.notifyWorkspaceChanged(folderPath)
        return { data: true }
      }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:createFile', async (_, { folderPath, relativePath, content }) => {
      try {
        const created = await createWorkspaceFile(folderPath, relativePath, typeof content === 'string' ? content : '')
        this.notifyWorkspaceChanged(folderPath)
        return { data: created }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:createDir', async (_, { folderPath, relativePath }) => {
      try {
        const created = await createWorkspaceDir(folderPath, relativePath)
        this.notifyWorkspaceChanged(folderPath)
        return { data: created }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:renameEntry', async (_, { folderPath, oldRelativePath, newRelativePath }) => {
      try {
        const renamed = await renameWorkspaceEntry(folderPath, oldRelativePath, newRelativePath)
        this.notifyWorkspaceChanged(folderPath)
        return { data: renamed }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:deleteEntry', async (_, { folderPath, relativePath }) => {
      try {
        await deleteWorkspaceEntry(folderPath, relativePath)
        this.notifyWorkspaceChanged(folderPath)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.on('workspace:defaultDir', (event) => { event.returnValue = this.getDefaultWorkspacesDir() })
    ipcMain.on('workspace:defaultProjectsDir', (event) => { event.returnValue = getDefaultProjectsDir() })
    ipcMain.handle('workspace:initializeSessions', async (event, legacy: unknown) => {
      requireMainFrame(event)
      if (legacy !== undefined && legacy !== null && typeof legacy !== 'string') throw new Error('Некорректная история чатов.')
      const origin = event.senderFrame?.url.startsWith('file:') ? 'desktop' : 'development'
      return this.sessionStore!.initialize(origin, legacy)
    })
    ipcMain.handle('workspace:saveImage', async (_, { folderPath, name, bytes }) => {
      try { return { attachment: await saveImage(folderPath, name, bytes) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:saveDocument', async (_, { folderPath, name, bytes }) => {
      try { return { attachment: await saveDocument(folderPath, name, bytes) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readImage', async (_, { folderPath, imagePath }) => {
      try { return { dataUrl: await readImage(folderPath, imagePath) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:saveAttachment', async (event, { folderPath, name, bytes }) => {
      try {
        requireMainFrame(event)
        return { attachment: await saveAttachment(folderPath, name, bytes) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:deleteAttachment', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        return { deleted: await deleteUploadedFile(folderPath, relativePath) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:readAttachmentBytes', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        const res = await readUploadedFileBytes(folderPath, relativePath)
        return { bytes: new Uint8Array(res.bytes), mime: res.mime }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:openAttachment', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        if (!isSafeUploadRelativePath(relativePath) && (typeof relativePath !== 'string' || !relativePath.trim())) {
          throw new Error('Недопустимый путь к файлу.')
        }
        const target = await resolveInsideRoot(folderPath, relativePath)
        const err = await shell.openPath(target)
        if (err) return { error: err }
        return { opened: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:writeClipboardText', async (event, text: unknown) => {
      try {
        requireMainFrame(event)
        const value = typeof text === 'string' ? text : ''
        clipboard.writeText(value)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:readClipboardText', async (event) => {
      try {
        requireMainFrame(event)
        return { text: clipboard.readText() }
      } catch (error) {
        return { text: '', error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:readClipboardFiles', async (event) => {
      try {
        requireMainFrame(event)
        const filePaths = readClipboardFilePaths().slice(0, 20)
        const files: Array<{ name: string; bytes: Uint8Array; mime?: string }> = []
        for (const filePath of filePaths) {
          try {
            const stat = await fs.stat(filePath)
            if (!stat.isFile() || stat.size > MAX_ATTACHMENT_BYTES) continue
            const buf = await fs.readFile(filePath)
            files.push({ name: path.basename(filePath), bytes: new Uint8Array(buf) })
          } catch {
            // Skip unreadable clipboard entries
          }
        }
        if (files.length === 0) {
          const img = clipboard.readImage()
          if (!img.isEmpty()) {
            const png = img.toPNG()
            if (png.length > 0 && png.length <= MAX_ATTACHMENT_BYTES) {
              files.push({ name: 'image.png', bytes: new Uint8Array(png), mime: 'image/png' })
            }
          }
        }
        return { files }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:exportArchive', async (_, sessions) => {
      try { return { bytes: await createChatArchive(sessions) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:importArchive', async (_, bytes) => {
      try {
        const sessions = await restoreChatArchive(bytes, path.join(app.getPath('userData'), 'restored-workspaces'))
        return { sessions }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    // 1. Create or ensure workspace directory for a chat session
    ipcMain.handle('workspace:create', async (_, { sessionId, customPath }) => {
      try {
        const targetDir = (typeof customPath === 'string' && customPath.trim())
          ? path.resolve(customPath.trim())
          : resolveSessionWorkspaceDir(sessionId)
        await fs.mkdir(targetDir, { recursive: true })

        return { success: true, folderPath: targetDir }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[WorkspaceIpcHandler] Failed to create workspace directory:', msg)
        return { success: false, error: msg }
      }
    })

    // 1b. Create a named project directory (with optional custom parent path)
    ipcMain.handle('workspace:createProject', async (event, payload: { name?: unknown; parentPath?: unknown } = {}) => {
      try {
        requireMainFrame(event)
        const name = typeof payload?.name === 'string' ? payload.name : ''
        const parentPath = typeof payload?.parentPath === 'string' ? payload.parentPath : undefined
        const resolved = await resolveNewProjectDir(name, parentPath)
        await fs.mkdir(resolved.folderPath, { recursive: true })
        return { success: true, folderPath: resolved.folderPath, name: resolved.name }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        return { success: false, error: msg }
      }
    })

    ipcMain.handle('workspace:saveSession', async (event, { session }: { session: PersistedChatSession }) => {
      try {
        requireMainFrame(event)
        if (!isValidChatSessions([session])) {
          return { success: false, error: 'Некорректные данные чата.' }
        }
        await this.sessionStore!.save(session)
        return { success: true }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[WorkspaceIpcHandler] Failed to save session.json:', msg)
        return { success: false, error: msg }
      }
    })

    ipcMain.handle('workspace:deleteSession', async (event, { sessionId }) => {
      try {
        requireMainFrame(event)
        if (typeof sessionId !== 'string') throw new Error('Некорректный идентификатор чата.')
        await this.sessionStore!.remove(sessionId)
        try { this.scheduledTasks?.discardSession(sessionId) }
        catch (error) { console.warn('Не удалось очистить отложенные задачи чата.', error) }
        await this.changes?.deleteSession(sessionId).catch(error => console.warn('Не удалось очистить данные изменений чата.', error))
        if (typeof sessionId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(sessionId.trim())) {
          await fs.rm(resolveSessionWorkspaceDir(sessionId), { recursive: true, force: true }).catch(() => {})
        }
        return { success: true }
      }
      catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) } }
    })

    // 3. Open system dialog to pick a folder
    ipcMain.handle('workspace:selectFolder', async (event) => {
      try {
        const win = BrowserWindow.fromWebContents(event.sender)
        const options: Electron.OpenDialogOptions = {
          properties: ['openDirectory', 'createDirectory'],
          title: 'Выберите рабочую папку для чата'
        }
        const result = win
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options)
        if (!result.canceled && result.filePaths.length > 0) {
          return result.filePaths[0]
        }
        return null
      } catch (err: unknown) {
        console.error('[WorkspaceIpcHandler] Failed to select folder:', err)
        return null
      }
    })

    // 4. Open folder in native file manager (Windows Explorer / macOS Finder)
    ipcMain.handle('workspace:openFolder', async (_, { folderPath }) => {
      try {
        if (!folderPath) {
          return { success: false, error: 'Путь к папке пуст' }
        }
        // Ensure folder exists before opening
        await fs.mkdir(folderPath, { recursive: true })
        const res = await shell.openPath(folderPath)
        if (res) {
          return { success: false, error: res }
        }
        return { success: true }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        return { success: false, error: msg }
      }
    })

    // 5. Return default root workspace path
    ipcMain.handle('workspace:getDefaultDir', async () => {
      return this.getDefaultWorkspacesDir()
    })

    // 6. Workspace Changes (Git + Session Baseline)
    ipcMain.handle('changes:getSummary', async (_, { sessionId, folderPath, includeNoise }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.getSummary(sessionId || '', folderPath, includeNoise === true) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:getFileDiff', async (_, { sessionId, folderPath, filePath, scope, status }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.getFileDiff(sessionId || '', folderPath, filePath, scope, status) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:stage', async (_, { folderPath, paths }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.stage(folderPath, paths)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:unstage', async (_, { folderPath, paths }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.unstage(folderPath, paths)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:discard', async (_, { sessionId, folderPath, filePath, scope, status }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.discardFile(sessionId || '', folderPath, filePath, scope, status)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:discardAll', async (_, { sessionId, folderPath, onlyChatTouched }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.discardAll(sessionId || '', folderPath, onlyChatTouched === true) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:revertHunk', async (_, { sessionId, folderPath, filePath, scope, hunkIndex }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.revertHunk(sessionId || '', folderPath, filePath, scope, hunkIndex)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:commit', async (_, { folderPath, message }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.commit(folderPath, message) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:initRepo', async (_, { folderPath }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.initRepo(folderPath)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:previewCheckpoint', async (_, { sessionId, folderPath, checkpointId }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.previewCheckpoint(sessionId || '', folderPath, checkpointId || '') }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:restoreCheckpoint', async (_, { sessionId, folderPath, checkpointId }) => {
      try {
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.restoreCheckpoint(sessionId || '', folderPath, checkpointId || '') }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    this.registerFolderWatch(
      'workspace:watch',
      'workspace:unwatch',
      'workspace:updated',
      this.fileWatchers,
      (folderPath, listener) => this.changes
        ? this.changes.watchWorkspaceFiles(folderPath, listener, shouldIgnoreWorkspaceFileWatchPath)
        : this.filesWatcher.watch(folderPath, listener, shouldIgnoreWorkspaceFileWatchPath)
    )
    this.registerFolderWatch(
      'changes:watch',
      'changes:unwatch',
      'changes:updated',
      this.changeWatchers,
      this.changes ? (folderPath, listener) => this.changes!.watch(folderPath, listener) : undefined
    )
  }

  private registerFolderWatch(
    watchChannel: string,
    unwatchChannel: string,
    updateChannel: string,
    watchers: Map<number, Map<string, SenderWatchEntry>>,
    subscribe?: (folderPath: string, listener: (changedFolder: string) => void) => () => void
  ): void {
    ipcMain.on(watchChannel, (event, { folderPath }: { folderPath?: string }) => {
      if (!subscribe || typeof folderPath !== 'string' || !folderPath.trim()) return
      const senderId = event.sender.id
      const resolved = path.resolve(folderPath)
      let byFolder = watchers.get(senderId)
      if (!byFolder) {
        byFolder = new Map()
        watchers.set(senderId, byFolder)
        event.sender.once('destroyed', () => {
          const map = watchers.get(senderId)
          if (map) {
            for (const entry of map.values()) entry.unwatch()
            watchers.delete(senderId)
          }
        })
      }
      const existing = byFolder.get(resolved)
      if (existing) {
        existing.refs += 1
        return
      }
      const unwatch = subscribe(resolved, (changedFolder) => {
        const target = webContents.fromId(senderId)
        if (!target || target.isDestroyed()) return
        try {
          target.send(updateChannel, { folderPath: changedFolder })
        } catch {
          // ignore closed renderer
        }
      })
      byFolder.set(resolved, { refs: 1, unwatch })
    })
    ipcMain.on(unwatchChannel, (event, { folderPath }: { folderPath?: string }) => {
      if (typeof folderPath !== 'string' || !folderPath.trim()) return
      const byFolder = watchers.get(event.sender.id)
      if (!byFolder) return
      const resolved = path.resolve(folderPath)
      const entry = byFolder.get(resolved)
      if (entry) {
        entry.refs -= 1
        if (entry.refs <= 0) {
          entry.unwatch()
          byFolder.delete(resolved)
        }
      }
    })
  }

  closeAllWatchers(): void {
    this.filesWatcher.closeAll()
    for (const map of this.fileWatchers.values()) {
      for (const entry of map.values()) entry.unwatch()
    }
    this.fileWatchers.clear()
    for (const map of this.changeWatchers.values()) {
      for (const entry of map.values()) entry.unwatch()
    }
    this.changeWatchers.clear()
  }
}
