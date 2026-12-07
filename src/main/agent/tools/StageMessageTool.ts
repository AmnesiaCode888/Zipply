import * as fs from 'fs/promises'
import * as path from 'path'
import { isSafeAttachmentRelativePath, type ChatAttachment } from '../../../shared/attachments'
import { MAX_ATTACHMENT_BYTES, readAttachmentProbe, saveAttachment } from '../../services/DocumentUploads'
import { isPathWithinFolder } from '../core/CommandPolicy'
import type { Blackboard } from '../core/Blackboard'
import { ToolBase, type ToolApprovalRequest, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import { resolveAndInspectPath } from './fs/fsShared'

export type StageMessageAction = 'start' | 'message' | 'attach' | 'finish'
export type StageAttachmentTarget = 'stage' | 'reply' | 'new_message'

export interface StageControlPayload {
  action: StageMessageAction
  message: string
  previousResult?: string
  attachments?: ChatAttachment[]
  target?: StageAttachmentTarget
}

const MAX_STAGE_TEXT_LENGTH = 500
const MAX_MESSAGE_TEXT_LENGTH = 4000
const MAX_STAGE_ATTACHMENTS = 10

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
  workspaceRoot: string
): Promise<boolean> {
  const config = blackboard.getArtifact('config') as {
    accessMode?: string
    trustedFolders?: unknown
    confirmAction?: (req: ToolApprovalRequest) => Promise<boolean>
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

  if (!config?.confirmAction) return false
  const approved = await config.confirmAction({
    kind: 'file',
    command: 'Прикрепление внешнего файла',
    target: actualPath,
    cwd: workspaceRoot,
    details: 'Файл за пределами рабочей папки будет скопирован во вложения чата.'
  })
  if (!approved) return false

  const nextAllowed = allowedPaths ?? new Set<string>()
  nextAllowed.add(actualPath)
  blackboard.setArtifact('allowedExternalReadPaths', nextAllowed)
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
    return 'Show phases/messages or attach files/media. Actions: start (begin phase; previous_result closes prior), message (standalone update), attach (target=stage|reply|new_message), finish (close before reply).'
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
        description: 'Phase (<=500) or message (<=4000).',
        maxLength: MAX_MESSAGE_TEXT_LENGTH
      },
      previous_result: {
        type: 'string',
        description: 'Closed phase summary.',
        maxLength: MAX_STAGE_TEXT_LENGTH
      },
      attachments: {
        type: 'array',
        description: 'File/media paths (<=10).',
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

  async execute(argumentsJson: string, blackboard: Blackboard): Promise<ToolResult> {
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

    let resolvedAttachments: ChatAttachment[] | undefined
    if (rawAttachments.length > 0) {
      const seenPaths = new Set<string>()
      const collected: ChatAttachment[] = []
      for (const rawPath of rawAttachments) {
        const trimmed = rawPath.trim()
        let target
        try {
          target = await resolveAndInspectPath(blackboard, trimmed)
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
          const permitted = await ensurePermittedExternalPath(blackboard, target.actualPath, target.workspaceRoot)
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

        if (isWorkspaceAttachment) {
          collected.push(await readAttachmentProbe(target.actualPath, stat.size, target.relPath))
        } else {
          try {
            const bytes = await fs.readFile(target.actualPath)
            const imported = await saveAttachment(target.workspaceRoot, path.basename(target.actualPath), bytes)
            collected.push(imported)
          } catch (err) {
            return {
              formattedContent: `Ошибка вложения "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
              error: true
            }
          }
        }
      }
      resolvedAttachments = collected
    }

    const resolvedTarget: StageAttachmentTarget | undefined = action === 'message'
      ? 'new_message'
      : resolvedAttachments?.length
        ? (explicitTarget ?? (action === 'start' ? 'stage' : 'reply'))
        : undefined

    const stageControl: StageControlPayload = {
      action,
      message,
      ...(previousResult ? { previousResult } : {}),
      ...(resolvedAttachments?.length ? { attachments: resolvedAttachments } : {}),
      ...(resolvedTarget ? { target: resolvedTarget } : {})
    }

    return {
      formattedContent: resolvedAttachments?.length ? `ok (+${resolvedAttachments.length} влож.)` : 'ok',
      success: true,
      data: { stageControl }
    }
  }
}
