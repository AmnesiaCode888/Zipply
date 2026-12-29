import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import * as fs from 'fs/promises'
import * as path from 'path'
import { isSafeAttachmentRelativePath, isSafeUploadRelativePath, type ChatAttachment } from '../../../shared/attachments'
import { MAX_ATTACHMENT_BYTES, readAttachmentProbe, saveAttachment } from '../../services/DocumentUploads'
import { sha256Buffer } from '../../services/pathUtils'
import { isPathWithinFolder } from '../core/CommandPolicy'
import type { Blackboard } from '../core/Blackboard'
import { cleanProgress } from '../core/PlanProgress'
import { captureAccess } from '../core/RunAccess'
import type { ChatConfig } from '../services/chat/types'
import { ToolBase, type ToolApprovalRequest, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import { resolveAndInspectPath } from './fs/fsShared'

export type StageMessageAction = 'start' | 'message' | 'attach' | 'finish'
export type StageAttachmentTarget = 'stage' | 'reply' | 'new_message'

export interface StageControlPayload {
  action: StageMessageAction
  message: string
  previousResult?: string
  attachments?: ChatAttachment[]
  /** Private, non-enumerable source hints for RunStages deduplication, in attachment order. */
  attachmentVersions?: string[]
  target?: StageAttachmentTarget
}

const MAX_STAGE_TEXT_LENGTH = 500
const MAX_MESSAGE_TEXT_LENGTH = 4000
const MAX_STAGE_ATTACHMENTS = 10
const MAX_SAVED_IMPORTS = 16

type SavedImport = { attachment: ChatAttachment; stamp: string; version: string }
// Never serialize the cache, inherit it from parent boards, or retain file contents.
const imports = new WeakMap<Blackboard, Map<string, SavedImport>>()

function uploadIdentity(stat: BigIntStats): string | undefined {
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) return undefined
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
}

async function uploadStamp(
  root: string, attachment: ChatAttachment, signal: AbortSignal, knownDigest?: string
): Promise<string | undefined> {
  if (!isSafeUploadRelativePath(attachment.path)) return undefined
  const file = path.join(root, attachment.path)
  try {
    if (await fs.realpath(file) !== file) return undefined
    const stat = await fs.lstat(file, { bigint: true })
    const identity = uploadIdentity(stat)
    if (!identity || Number(stat.size) !== attachment.size || stat.size > MAX_ATTACHMENT_BYTES) return undefined
    if (knownDigest) return identity + '/' + knownDigest

    signal.throwIfAborted()
    const flags = process.platform === 'win32' ? 'r' : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    const handle = await fs.open(file, flags)
    try {
      if (uploadIdentity(await handle.stat({ bigint: true })) !== identity || await fs.realpath(file) !== file) return undefined
      const digest = createHash('sha256')
      const buffer = Buffer.allocUnsafe(64 * 1024)
      for (let left = Number(stat.size); left > 0;) {
        signal.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, left), null)
        if (!bytesRead) return undefined
        digest.update(buffer.subarray(0, bytesRead))
        left -= bytesRead
      }
      if (uploadIdentity(await handle.stat({ bigint: true })) !== identity ||
          uploadIdentity(await fs.lstat(file, { bigint: true })) !== identity ||
          await fs.realpath(file) !== file) return undefined
      return identity + '/' + digest.digest('hex')
    } finally { await handle.close() }
  } catch {
    // Missing, replaced or inaccessible copies cannot serve as cached imports.
    return undefined
  }
}

async function importAttachment(
  board: Blackboard, root: string, source: string, sourceVersion: string, access: ReturnType<typeof captureAccess>
): Promise<{ attachment: ChatAttachment; version: string }> {
  if (await fs.realpath(source) !== source) throw new Error('Файл изменился во время прикрепления.')
  const bytes = await fs.readFile(source, { signal: access.signal })
  if (access.signal.aborted || access.outdated()) throw new Error('Прикрепление файлов отменено.')
  if (bytes.length > MAX_ATTACHMENT_BYTES || await fs.realpath(source) !== source) {
    throw new Error('Файл изменился во время прикрепления.')
  }
  const digest = sha256Buffer(bytes)
  const key = sha256Buffer(JSON.stringify([root, sourceVersion, digest]))
  const cache = imports.get(board) ?? new Map<string, SavedImport>()
  const prior = cache.get(key)
  if (prior && await uploadStamp(root, prior.attachment, access.signal) === prior.stamp) {
    return { attachment: { ...prior.attachment }, version: prior.version }
  }
  if (access.signal.aborted || access.outdated()) throw new Error('Прикрепление файлов отменено.')
  const attachment = await saveAttachment(root, path.basename(source), bytes)
  // A repaired link must be deliverable even if the original source is unchanged.
  const version = prior ? sha256Buffer(key + attachment.id) : key
  // saveAttachment can normalize images. Fingerprint those after normalization.
  const stamp = await uploadStamp(root, attachment, access.signal, attachment.kind === 'image' ? undefined : digest)
  if (stamp && !access.signal.aborted && !access.outdated()) {
    cache.set(key, { attachment: { ...attachment }, version, stamp })
    if (cache.size > MAX_SAVED_IMPORTS) cache.delete(cache.keys().next().value!)
    imports.set(board, cache)
  }
  return { attachment, version }
}

function normalizeStageText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/gu, ' ').trim()
}

function normalizeMessageText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim()
}

function parseStageArgs(argumentsJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(argumentsJson)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function isStageMessageAction(value: unknown): value is StageMessageAction {
  return value === 'start' || value === 'message' || value === 'attach' || value === 'finish'
}

function isStageAttachmentTarget(value: unknown): value is StageAttachmentTarget {
  return value === 'stage' || value === 'reply' || value === 'new_message'
}

function getTrustedFolders(blackboard: Blackboard, rawConfigFolders: unknown): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const push = (entry: unknown): void => {
    if (typeof entry !== 'string') return
    const trimmed = entry.trim()
    if (!trimmed) return
    const resolved = path.resolve(trimmed)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!seen.has(key)) {
      seen.add(key)
      result.push(resolved)
    }
  }
  if (Array.isArray(rawConfigFolders)) {
    for (const item of rawConfigFolders) push(item)
  }
  const boardTrusted = blackboard.getArtifact('trustedFolders')
  if (boardTrusted instanceof Set || Array.isArray(boardTrusted)) {
    for (const item of boardTrusted) push(item)
  }
  return result
}

async function ensurePermittedExternalPath(
  blackboard: Blackboard,
  actualPath: string,
  workspaceRoot: string,
  access: ReturnType<typeof captureAccess>,
  pendingGrants: string[]
): Promise<boolean> {
  const config = blackboard.getArtifact('config') as {
    accessMode?: string
    trustedFolders?: unknown
    confirmAction?: (req: ToolApprovalRequest, signal?: AbortSignal) => Promise<boolean>
  } | undefined

  if (config?.accessMode === 'unrestricted') {
    return true
  }

  const trustedFolders = getTrustedFolders(blackboard, config?.trustedFolders)
  if (trustedFolders.some(folder => isPathWithinFolder(folder, actualPath))) {
    return true
  }

  const allowedPaths = blackboard.getArtifact('allowedExternalReadPaths') as Set<string> | undefined
  if (allowedPaths?.has(actualPath)) return true

  const allowedRoots = blackboard.getArtifact('allowedExternalReadRoots') as Set<string> | undefined
  if (allowedRoots?.size) {
    for (const root of allowedRoots) {
      if (isPathWithinFolder(root, actualPath)) return true
    }
  }

  const confirm = config?.confirmAction
  if (!confirm) return false
  const approved = await access.confirm(signal => confirm({
    kind: 'file',
    command: 'Прикрепление внешнего файла',
    target: actualPath,
    cwd: workspaceRoot,
    details: 'Файл за пределами рабочей папки будет скопирован во вложения чата.'
  }, signal))
  if (!approved || access.signal.aborted || access.outdated()) return false

  pendingGrants.push(actualPath)
  return true
}

/**
 * StageMessageTool — unified Zipply messaging tool for phase updates,
 * standalone intermediate messages, and universal media/file attachments.
 */
export class StageMessageTool extends ToolBase {
  get name(): string {
    return 'stage_message'
  }

  get description(): string {
    return 'start: title. message: chat update. finish: optional outcome. attach: paths.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      action: {
        type: 'string',
        enum: ['start', 'message', 'attach', 'finish'],
        required: true
      },
      message: {
        type: 'string',
        description: 'Title/result ≤500. Update ≤4000.',
        maxLength: MAX_MESSAGE_TEXT_LENGTH
      },
      previous_result: {
        type: 'string',
        maxLength: MAX_STAGE_TEXT_LENGTH
      },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        maxItems: MAX_STAGE_ATTACHMENTS
      },
      target: {
        type: 'string',
        enum: ['stage', 'reply', 'new_message']
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'meta',
      mutates: false,
      parallelSafe: false,
      cacheable: false,
      skipApproval: true,
      hideFromActivity: true
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseStageArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы stage_message должны быть JSON-объектом.'
    if (!isStageMessageAction(args.action)) {
      return 'Ошибка: поле action должно быть "start", "message", "attach" или "finish".'
    }

    const action = args.action
    const target = args.target
    if (target !== undefined && !isStageAttachmentTarget(target)) {
      return 'Ошибка: поле target должно быть "stage", "reply" или "new_message".'
    }
    if (action === 'message' && target !== undefined && target !== 'new_message') {
      return 'Ошибка: для action="message" поле target может быть только "new_message".'
    }
    if (action === 'start' && target === 'new_message') {
      return 'Ошибка: для action="start" поле target может быть "stage" или "reply".'
    }

    const isMessageBody = action === 'message' || (action === 'attach' && target === 'new_message')
    const message = isMessageBody ? normalizeMessageText(args.message) : normalizeStageText(args.message)
    const maxMessageLen = isMessageBody ? MAX_MESSAGE_TEXT_LENGTH : MAX_STAGE_TEXT_LENGTH

    if ((action === 'start' || action === 'finish') && !message) {
      return 'Ошибка: поле message не должно быть пустым.'
    }
    if (message.length > maxMessageLen) {
      return `Ошибка: поле message не должно превышать ${maxMessageLen} символов.`
    }

    if (args.previous_result !== undefined) {
      if (typeof args.previous_result !== 'string') {
        return 'Ошибка: поле previous_result должно быть строкой.'
      }
      if (normalizeStageText(args.previous_result).length > MAX_STAGE_TEXT_LENGTH) {
        return `Ошибка: поле previous_result не должно превышать ${MAX_STAGE_TEXT_LENGTH} символов.`
      }
    }

    if (args.attachments !== undefined) {
      if (!Array.isArray(args.attachments)) {
        return 'Ошибка: поле attachments должно быть массивом путей.'
      }
      if (args.attachments.length > MAX_STAGE_ATTACHMENTS) {
        return `Ошибка: нельзя прикрепить больше ${MAX_STAGE_ATTACHMENTS} вложений за один вызов.`
      }
      for (const item of args.attachments) {
        if (typeof item !== 'string' || !item.trim()) {
          return 'Ошибка: каждый путь в attachments должен быть непустой строкой.'
        }
      }
    }

    const attachmentCount = Array.isArray(args.attachments) ? args.attachments.length : 0
    if (action === 'attach' && attachmentCount === 0) {
      return 'Ошибка: для action="attach" передайте хотя бы один путь в attachments.'
    }
    if (action === 'message' && !message && attachmentCount === 0) {
      return 'Ошибка: для action="message" передайте непустой message или хотя бы один путь в attachments.'
    }

    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard, signal?: AbortSignal): Promise<ToolResult> {
    const validationError = this.validate(argumentsJson)
    const args = parseStageArgs(argumentsJson)
    if (!args || validationError) {
      return { formattedContent: validationError || 'Ошибка параметров stage_message.', error: true }
    }

    const action = args.action as StageMessageAction
    const explicitTarget = isStageAttachmentTarget(args.target) ? args.target : undefined
    const isMessageBody = action === 'message' || (action === 'attach' && explicitTarget === 'new_message')
    const message = isMessageBody ? normalizeMessageText(args.message) : normalizeStageText(args.message)
    const previousResult = (action === 'start' || action === 'message' || (action === 'attach' && explicitTarget === 'new_message'))
      ? normalizeStageText(args.previous_result)
      : ''
    const rawAttachments = Array.isArray(args.attachments) ? (args.attachments as string[]) : []

    const resolvedAttachments: ChatAttachment[] = []
    const versions: string[] = []
    if (rawAttachments.length > 0) {
      const access = captureAccess(blackboard.getArtifact<ChatConfig>('config'), signal)
      const stopped = () => access.signal.aborted || access.outdated()
      const cancelled = { formattedContent: 'Прикрепление файлов отменено.', error: true }
      if (stopped()) return cancelled
      const pendingGrants: string[] = []
      const seenPaths = new Set<string>()
      for (const rawPath of rawAttachments) {
        const trimmed = rawPath.trim()
        let target
        try {
          target = await resolveAndInspectPath(blackboard, trimmed)
          if (stopped()) return cancelled
        } catch (err) {
          return {
            formattedContent: `Ошибка вложения "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
            error: true
          }
        }

        const dedupKey = process.platform === 'win32' ? target.actualPath.toLowerCase() : target.actualPath
        if (seenPaths.has(dedupKey)) continue
        seenPaths.add(dedupKey)

        const isWorkspaceAttachment = !target.external && isSafeAttachmentRelativePath(target.relPath)
        if (!isWorkspaceAttachment) {
          const permitted = await ensurePermittedExternalPath(blackboard, target.actualPath, target.workspaceRoot, access, pendingGrants)
          if (stopped()) return cancelled
          if (!permitted) {
            return {
              formattedContent: `Ошибка вложения "${trimmed}": доступ к файлу вне рабочей папки отклонён.`,
              error: true
            }
          }
        }

        let stat
        try {
          stat = await fs.stat(target.actualPath)
          if (stopped()) return cancelled
        } catch {
          return {
            formattedContent: `Ошибка вложения "${trimmed}": файл не найден.`,
            error: true
          }
        }
        if (!stat.isFile()) {
          return {
            formattedContent: `Ошибка вложения "${trimmed}": путь не является файлом.`,
            error: true
          }
        }
        if (stat.size > MAX_ATTACHMENT_BYTES) {
          return {
            formattedContent: `Ошибка вложения "${trimmed}": размер превышает 50 МБ.`,
            error: true
          }
        }

        const sourceVersion = sha256Buffer(JSON.stringify([
          dedupKey, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs
        ]))
        try {
          if (isWorkspaceAttachment) {
            resolvedAttachments.push(await readAttachmentProbe(target.actualPath, stat.size, target.relPath))
            versions.push(sourceVersion)
          } else {
            const imported = await importAttachment(blackboard, target.workspaceRoot, target.actualPath, sourceVersion, access)
            resolvedAttachments.push(imported.attachment)
            versions.push(imported.version)
          }
          if (stopped()) return cancelled
        } catch (err) {
          if (stopped()) return cancelled
          return {
            formattedContent: `Ошибка вложения "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
            error: true
          }
        }
      }
      // A cancelled or failed import must not leave new permissions on the shared board.
      if (pendingGrants.length) {
        const allowed = blackboard.getArtifact<Set<string>>('allowedExternalReadPaths') ?? new Set<string>()
        for (const grant of pendingGrants) allowed.add(grant)
        blackboard.setArtifact('allowedExternalReadPaths', allowed)
      }
    }

    const resolvedTarget: StageAttachmentTarget | undefined = action === 'message'
      ? 'new_message'
      : resolvedAttachments.length
        ? (explicitTarget ?? (action === 'start' ? 'stage' : 'reply'))
        : undefined

    const stageControl: StageControlPayload = {
      action,
      message: cleanProgress(message),
      ...(previousResult ? { previousResult: cleanProgress(previousResult) } : {}),
      ...(resolvedAttachments.length ? { attachments: resolvedAttachments } : {}),
      ...(resolvedTarget ? { target: resolvedTarget } : {})
    }
    if (versions.length) Object.defineProperty(stageControl, 'attachmentVersions', { value: versions })

    return {
      formattedContent: resolvedAttachments.length ? `ok (+${resolvedAttachments.length} влож.)` : 'ok',
      success: true,
      data: { stageControl }
    }
  }
}
