import { isValidChatSessions } from '../../shared/chatValidation'
import type { PersistedChatSession } from '../../shared/chatSession'
import { isMainFrame, isPlainObject, requireMainFrame } from './agentIpcTypes'
import { ipcMain, dialog, shell, app, BrowserWindow, webContents, clipboard } from 'electron'
import * as fs from 'fs/promises'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { SessionStore } from '../services/SessionStore'
import { saveImage, readImage } from '../services/ImageUploads'
import {
  MAX_ATTACHMENT_BYTES,
  deleteUploadedFile,
  getPdfAttachmentWarning,
  readWorkspaceAttachmentBytes,
  saveAttachment,
  saveDocument
} from '../services/DocumentUploads'
import { isSafeAttachmentRelativePath, isSafeUploadRelativePath } from '../../shared/attachments'
import { recognizePdfPage } from '../services/PdfOcr'
import { createChatArchive, restoreChatArchive } from '../services/ChatArchive'
import { getDefaultProjectsDir, getDefaultWorkspacesDir, resolveNewProjectDir, resolveSessionWorkspaceDir } from '../services/PlatformPaths'
import {
  createWorkspaceDir,
  createWorkspaceFile,
  deleteWorkspaceEntry,
  diagnoseWorkspaceFile,
  inspectPreviewForPath,
  listWorkspaceFiles,
  querySpreadsheetAtPath,
  querySqliteAtPath,
  queryWorkspaceSpreadsheet,
  queryWorkspaceSqlite,
  readArchiveEntryAtPath,
  readTextChunkForPath,
  readWorkspaceArchiveEntry,
  readWorkspacePreview,
  readWorkspaceText,
  readWorkspaceTextChunk,
  renameWorkspaceEntry,
  resolveWorkspaceRevealPath,
  WorkspaceTextConflict,
  writeWorkspaceText
} from '../services/WorkspaceFiles'
import { ExternalFileRegistry } from '../services/ExternalFileRegistry'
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

const EXECUTABLE_ATTACHMENT_EXTENSIONS = new Set([
  '.exe', '.msi', '.msp', '.bat', '.cmd', '.com', '.scr', '.pif',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.ps1', '.psm1',
  '.hta', '.cpl', '.lnk', '.reg', '.sh', '.bash', '.zsh', '.command',
  '.app', '.dmg', '.pkg', '.deb', '.rpm', '.appimage', '.jar',
  '.dll', '.so', '.dylib'
])

function isPathInsideBase(baseDir: string, targetPath: string): boolean {
  if (!baseDir) return false
  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(targetPath)
  const normBase = process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase
  const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget
  const rel = path.relative(normBase, normTarget)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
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
  private readonly externalFiles = new ExternalFileRegistry()
  private readonly externalFileSenders = new Set<number>()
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
    ipcMain.handle('workspace:diagnostics', async (event, rawPayload: unknown) => {
      requireMainFrame(event)
      if (!isPlainObject(rawPayload)) return { error: 'Некорректные параметры диагностики.' }
      const { folderPath, relativePath, runServer, sourceText } = rawPayload
      if (
        typeof folderPath !== 'string' ||
        typeof relativePath !== 'string' ||
        (sourceText !== undefined && typeof sourceText !== 'string')
      ) {
        return { error: 'Некорректные параметры диагностики.' }
      }
      const key = event.sender.id
      this.diagnostics.get(key)?.abort()
      const controller = new AbortController()
      this.diagnostics.set(key, controller)
      try { return { data: await diagnoseWorkspaceFile(folderPath, relativePath, controller.signal, runServer === true, sourceText) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
      finally { if (this.diagnostics.get(key) === controller) this.diagnostics.delete(key) }
    })
    ipcMain.on('workspace:cancelDiagnostics', event => {
      if (!isMainFrame(event)) return
      this.diagnostics.get(event.sender.id)?.abort()
    })
    ipcMain.handle('workspace:listFiles', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        return { data: await listWorkspaceFiles(folderPath, relativePath) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readText', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        return { data: await readWorkspaceText(folderPath, relativePath) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readPreview', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        return { data: await readWorkspacePreview(folderPath, relativePath) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:querySqlite', async (event, { folderPath, relativePath, query }) => {
      try {
        requireMainFrame(event)
        return { data: await queryWorkspaceSqlite(folderPath, relativePath, query ?? {}) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:querySpreadsheet', async (event, { folderPath, relativePath, query }) => {
      try {
        requireMainFrame(event)
        return { data: await queryWorkspaceSpreadsheet(folderPath, relativePath, query ?? {}) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readArchiveEntry', async (event, { folderPath, relativePath, entryPath }) => {
      try {
        requireMainFrame(event)
        return { data: await readWorkspaceArchiveEntry(folderPath, relativePath, entryPath) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readTextChunk', async (event, { folderPath, relativePath, query }) => {
      try {
        requireMainFrame(event)
        return { data: await readWorkspaceTextChunk(folderPath, relativePath, query) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:pickAndOpenExternalFile', async (event) => {
      try {
        requireMainFrame(event)
        const win = BrowserWindow.fromWebContents(event.sender)
        const options: Electron.OpenDialogOptions = {
          properties: ['openFile'],
          title: 'Открыть файл'
        }
        const result = win
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options)
        if (result.canceled || result.filePaths.length === 0) {
          return { canceled: true }
        }
        const absPath = result.filePaths[0]
        const stat = await fs.stat(absPath)
        if (!stat.isFile()) {
          return { error: 'Выбранный объект не является файлом.' }
        }
        const senderId = event.sender.id
        if (!this.externalFileSenders.has(senderId)) {
          this.externalFileSenders.add(senderId)
          event.sender.once('destroyed', () => {
            this.externalFiles.clearSender(senderId)
            this.externalFileSenders.delete(senderId)
          })
        }
        return { data: this.externalFiles.register(senderId, absPath, stat.size) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:readExternalPreview', async (event, { token }) => {
      try {
        requireMainFrame(event)
        const absPath = this.externalFiles.resolve(event.sender.id, token)
        return { data: await inspectPreviewForPath(absPath) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:queryExternalSpreadsheet', async (event, { token, query }) => {
      try {
        requireMainFrame(event)
        const absPath = this.externalFiles.resolve(event.sender.id, token)
        return { data: await querySpreadsheetAtPath(absPath, query ?? {}) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:queryExternalSqlite', async (event, { token, query }) => {
      try {
        requireMainFrame(event)
        const absPath = this.externalFiles.resolve(event.sender.id, token)
        return { data: await querySqliteAtPath(absPath, query ?? {}) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readExternalArchiveEntry', async (event, { token, entryPath }) => {
      try {
        requireMainFrame(event)
        const absPath = this.externalFiles.resolve(event.sender.id, token)
        return { data: await readArchiveEntryAtPath(absPath, entryPath) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readExternalTextChunk', async (event, { token, query }) => {
      try {
        requireMainFrame(event)
        const absPath = this.externalFiles.resolve(event.sender.id, token)
        return { data: await readTextChunkForPath(absPath, query) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:openExternalToken', async (event, { token }) => {
      try {
        requireMainFrame(event)
        const absPath = this.externalFiles.resolve(event.sender.id, token)
        const ext = path.extname(absPath).toLowerCase()
        if (EXECUTABLE_ATTACHMENT_EXTENSIONS.has(ext)) {
          shell.showItemInFolder(absPath)
          return { data: { opened: true, revealed: true } }
        }
        const err = await shell.openPath(absPath)
        if (err) return { error: err }
        return { data: { opened: true } }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:revealExternalToken', async (event, { token }) => {
      try {
        requireMainFrame(event)
        const absPath = this.externalFiles.resolve(event.sender.id, token)
        shell.showItemInFolder(absPath)
        return { data: true }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:revealFile', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        const target = await resolveWorkspaceRevealPath(folderPath, relativePath)
        shell.showItemInFolder(target)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:writeText', async (event, { folderPath, relativePath, expected, content, sessionId }) => {
      try {
        requireMainFrame(event)
        if (this.changes && typeof sessionId === 'string' && sessionId) {
          const abs = await resolveInsideRoot(folderPath, relativePath)
          await this.changes.capturePreEdit(sessionId, folderPath, abs, 'editor')
        }
        await writeWorkspaceText(folderPath, relativePath, expected, content)
        this.notifyWorkspaceChanged(folderPath)
        return { data: true }
      }
      catch (error) {
        if (error instanceof WorkspaceTextConflict) return { error: error.message, conflict: { diskText: error.diskText } }
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:createFile', async (event, { folderPath, relativePath, content }) => {
      try {
        requireMainFrame(event)
        const created = await createWorkspaceFile(folderPath, relativePath, typeof content === 'string' ? content : '')
        this.notifyWorkspaceChanged(folderPath)
        return { data: created }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:createDir', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        const created = await createWorkspaceDir(folderPath, relativePath)
        this.notifyWorkspaceChanged(folderPath)
        return { data: created }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:renameEntry', async (event, { folderPath, oldRelativePath, newRelativePath }) => {
      try {
        requireMainFrame(event)
        const renamed = await renameWorkspaceEntry(folderPath, oldRelativePath, newRelativePath)
        this.notifyWorkspaceChanged(folderPath)
        return { data: renamed }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:deleteEntry', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        await deleteWorkspaceEntry(folderPath, relativePath)
        this.notifyWorkspaceChanged(folderPath)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.on('workspace:defaultDir', (event) => {
      if (!isMainFrame(event)) { event.returnValue = ''; return }
      event.returnValue = this.getDefaultWorkspacesDir()
    })
    ipcMain.on('workspace:defaultProjectsDir', (event) => {
      if (!isMainFrame(event)) { event.returnValue = ''; return }
      event.returnValue = getDefaultProjectsDir()
    })
    ipcMain.handle('workspace:initializeSessions', async (event, legacy: unknown) => {
      requireMainFrame(event)
      if (legacy !== undefined && legacy !== null && typeof legacy !== 'string') throw new Error('Некорректная история чатов.')
      const origin = event.senderFrame?.url.startsWith('file:') ? 'desktop' : 'development'
      return this.sessionStore!.initialize(origin, legacy)
    })
    ipcMain.handle('workspace:initializeSessionSummaries', async (event, legacy: unknown) => {
      requireMainFrame(event)
      if (legacy !== undefined && legacy !== null && typeof legacy !== 'string') throw new Error('Некорректная история чатов.')
      const origin = event.senderFrame?.url.startsWith('file:') ? 'desktop' : 'development'
      return this.sessionStore!.initializeSummaries(origin, legacy)
    })
    ipcMain.handle('workspace:readSession', async (event, sessionId: unknown) => {
      requireMainFrame(event)
      if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) return null
      return this.sessionStore!.loadSession(sessionId)
    })
    ipcMain.handle('workspace:saveImage', async (event, { folderPath, name, bytes }) => {
      try {
        requireMainFrame(event)
        return { attachment: await saveImage(folderPath, name, bytes) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:saveDocument', async (event, { folderPath, name, bytes }) => {
      try {
        requireMainFrame(event)
        return { attachment: await saveDocument(folderPath, name, bytes) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:readImage', async (event, { folderPath, imagePath }) => {
      try {
        requireMainFrame(event)
        return { dataUrl: await readImage(folderPath, imagePath) }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:saveAttachment', async (event, { folderPath, name, bytes }) => {
      try {
        requireMainFrame(event)
        const attachment = await saveAttachment(folderPath, name, bytes)
        const warning = attachment.mime === 'application/pdf' ? await getPdfAttachmentWarning(bytes) : undefined
        return { attachment, warning }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:recognizePdfPage', async (event, { bytes, language }) => {
      try {
        requireMainFrame(event)
        return { data: await recognizePdfPage(bytes, language) }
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
    ipcMain.handle('workspace:availableDraftAttachments', async (event, input: unknown): Promise<string[]> => {
      requireMainFrame(event)
      if (!isPlainObject(input) || typeof input.folderPath !== 'string' || !Array.isArray(input.paths) ||
          input.paths.length > 100 || !input.paths.every(isSafeUploadRelativePath)) return []
      const folderPath = input.folderPath
      const available = await Promise.all(input.paths.map(async (relativePath: string) => {
        try {
          const target = await resolveInsideRoot(folderPath, relativePath)
          if (!(await fs.stat(target)).isFile()) return null
          await fs.access(target, fs.constants.R_OK)
          return relativePath
        } catch { return null }
      }))
      return available.filter((item): item is string => item !== null)
    })
    ipcMain.handle('workspace:readAttachmentBytes', async (event, { folderPath, relativePath }) => {
      try {
        requireMainFrame(event)
        const res = await readWorkspaceAttachmentBytes(folderPath, relativePath)
        return { bytes: new Uint8Array(res.bytes), mime: res.mime }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('workspace:openAttachment', async (event, { folderPath, relativePath, mode }) => {
      try {
        requireMainFrame(event)
        if (typeof relativePath !== 'string' || !relativePath.trim() || !isSafeAttachmentRelativePath(relativePath)) {
          throw new Error('Недопустимый путь к файлу.')
        }
        const target = await resolveInsideRoot(folderPath, relativePath)
        const ext = path.extname(target).toLowerCase()
        if (mode === 'reveal' || EXECUTABLE_ATTACHMENT_EXTENSIONS.has(ext)) {
          shell.showItemInFolder(target)
          return { opened: true, revealed: true }
        }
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
    ipcMain.handle('workspace:exportArchive', async (event, sessions) => {
      try {
        requireMainFrame(event)
        const bytes = await createChatArchive(sessions, async paths => {
          const result = await dialog.showMessageBox({
            type: 'warning',
            message: 'Недоступных вложений: ' + paths.length,
            detail: paths.join('\n'),
            buttons: ['Отмена', 'Экспортировать с отметками о пропусках'],
            defaultId: 0, cancelId: 0
          })
          return result.response === 1
        })
        return { bytes }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    ipcMain.handle('workspace:importArchive', async (event, bytes) => {
      try {
        requireMainFrame(event)
        const sessions = await restoreChatArchive(bytes, path.join(app.getPath('userData'), 'restored-workspaces'))
        return { sessions }
      } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    })
    // 1. Create or ensure workspace directory for a chat session
    ipcMain.handle('workspace:create', async (event, { sessionId, customPath }) => {
      try {
        requireMainFrame(event)
        const hasCustom = typeof customPath === 'string' && customPath.trim().length > 0
        if (hasCustom && customPath.includes('\0')) {
          return { success: false, error: 'Недопустимый путь к папке.' }
        }
        const targetDir = hasCustom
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
        requireMainFrame(event)
        const win = BrowserWindow.fromWebContents(event.sender)
        const options: Electron.OpenDialogOptions = {
          properties: ['openDirectory', 'createDirectory'],
          title: 'Выберите папку'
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
    ipcMain.handle('workspace:openFolder', async (event, { folderPath }) => {
      try {
        requireMainFrame(event)
        if (typeof folderPath !== 'string' || !folderPath.trim() || folderPath.includes('\0')) {
          return { success: false, error: 'Путь к папке пуст' }
        }
        const resolved = path.resolve(folderPath.trim())
        const managedBases = [
          this.getDefaultWorkspacesDir(),
          getDefaultProjectsDir(),
          typeof app?.getPath === 'function' ? app.getPath('userData') : ''
        ]
        if (managedBases.some(base => isPathInsideBase(base, resolved))) {
          await fs.mkdir(resolved, { recursive: true })
        } else {
          const stat = await fs.stat(resolved)
          if (!stat.isDirectory()) {
            return { success: false, error: 'Указанный путь не является папкой' }
          }
        }
        const res = await shell.openPath(resolved)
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
    ipcMain.handle('workspace:getDefaultDir', async (event) => {
      requireMainFrame(event)
      return this.getDefaultWorkspacesDir()
    })

    // 6. Workspace Changes (Git + Session Baseline)
    ipcMain.handle('changes:getSummary', async (event, { sessionId, folderPath, includeNoise }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.getSummary(sessionId || '', folderPath, includeNoise === true) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:getFileDiff', async (event, { sessionId, folderPath, filePath, scope, status }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.getFileDiff(sessionId || '', folderPath, filePath, scope, status) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:stage', async (event, { folderPath, paths }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.stage(folderPath, paths)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:unstage', async (event, { folderPath, paths }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.unstage(folderPath, paths)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:discard', async (event, { sessionId, folderPath, filePath, scope, status }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.discardFile(sessionId || '', folderPath, filePath, scope, status)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:discardAll', async (event, { sessionId, folderPath, onlyChatTouched }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.discardAll(sessionId || '', folderPath, onlyChatTouched === true) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:revertHunk', async (event, { sessionId, folderPath, filePath, scope, hunkIndex }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.revertHunk(sessionId || '', folderPath, filePath, scope, hunkIndex)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:commit', async (event, { folderPath, message }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.commit(folderPath, message) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:initRepo', async (event, { folderPath }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        await this.changes.initRepo(folderPath)
        return { data: true }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:previewCheckpoint', async (event, { sessionId, folderPath, checkpointId }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.previewCheckpoint(sessionId || '', folderPath, checkpointId || '') }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    })
    ipcMain.handle('changes:restoreCheckpoint', async (event, { sessionId, folderPath, checkpointId, token }) => {
      try {
        requireMainFrame(event)
        if (!this.changes) throw new Error('Сервис изменений не инициализирован.')
        return { data: await this.changes.restoreCheckpoint(sessionId || '', folderPath, checkpointId || '', typeof token === 'string' ? token : '') }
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
    subscribe?: (folderPath: string, listener: (changedFolder: string, paths?: string[], mode?: 'live' | 'polling' | 'offline') => void) => () => void
  ): void {
    ipcMain.on(watchChannel, (event, rawPayload: unknown) => {
      if (!isMainFrame(event) || !subscribe || !isPlainObject(rawPayload)) return
      const folderPath = rawPayload.folderPath
      if (typeof folderPath !== 'string' || !folderPath.trim()) return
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
      const unwatch = subscribe(resolved, (changedFolder, _paths, mode) => {
        const target = webContents.fromId(senderId)
        if (!target || target.isDestroyed()) return
        try {
          target.send(updateChannel, { folderPath: changedFolder, ...(mode ? { mode } : {}) })
        } catch {
          // ignore closed renderer
        }
      })
      byFolder.set(resolved, { refs: 1, unwatch })
    })
    ipcMain.on(unwatchChannel, (event, rawPayload: unknown) => {
      if (!isMainFrame(event) || !isPlainObject(rawPayload)) return
      const folderPath = rawPayload.folderPath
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
