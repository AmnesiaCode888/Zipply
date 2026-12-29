import { withFileMutationLock } from '../core/fileMutationLock'
import * as fs from 'fs/promises'
import type { Blackboard } from '../core/Blackboard'
import {
  ToolBase,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult,
  type ToolTargetRef
} from '../core/ToolBase'
import { isBinaryFile, writeFileAtomic } from '../../services/pathUtils'
import { isPersonalPromptTarget } from '../core/agentWorkspacePath'
import { MAX_USER_PROMPT_BYTES } from '../../../shared/userPrompt'
import { buildFileDiff } from './fs/diffBuilder'
import { validateJsonEdit } from './fs/jsonEditValidation'
import { applyStringEdits, type StringEditInput } from './fs/fuzzyEdit'
import { applyAnchorEdits, type AnchorEditInput } from './fs/hashline'
import {
  applyLineEndingAndBom,
  collectPostEditDiagnostics,
  detectLineEndingAndBom,
  ensureFreshForEdit,
  formatDiagnosticsNote,
  formatMissingPathError,
  markFileRead,
  parseToolArgs,
  resolveAndInspectPath
} from './fs/fsShared'

function isStringEditRecord(value: unknown): value is StringEditInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.old_string === 'string' && typeof rec.new_string === 'string'
}

function isAnchorEditRecord(value: unknown): value is AnchorEditInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.start_anchor === 'string' && rec.start_anchor.trim().length > 0
}

/**
 * EditFileTool (`edit_file`) — targeted code editing with:
 * - exact/fuzzy string replacement (`old_string`/`new_string`),
 * - atomic sequential multi-edits (`edits`),
 * - hashline anchor edits (`anchor_edits`).
 */
export class EditFileTool extends ToolBase {
  get name(): string {
    return 'edit_file'
  }

  get description(): string {
    return 'After read_file use one of old_string+new_string, edits[], anchor_edits[]. Strip LINE#HASH| from text.'
  }

  getDefinitionForMode(mode: 'hybrid' | 'hashline' | 'string'): { description: string; parameters: Record<string, ToolParameterDef> } {
    if (mode === 'hashline') {
      return {
        description: 'After read_file edit using anchor_edits[] with LINE#TAG anchors. Omit LINE#TAG| from new_string.',
        parameters: {
          path: this.parameters.path,
          anchor_edits: this.parameters.anchor_edits
        }
      }
    }
    if (mode === 'string') {
      return {
        description: 'After read_file replace exact old_string with new_string.',
        parameters: {
          path: this.parameters.path,
          old_string: this.parameters.old_string,
          new_string: this.parameters.new_string,
          replace_all: this.parameters.replace_all
        }
      }
    }
    return { description: this.description, parameters: this.parameters }
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      path: {
        type: 'string',
        minLength: 1,
        required: true
      },
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      replace_all: {
        type: 'boolean',
        default: false
      },
      edits: {
        type: 'array',
        description: 'Sequential edits.',
        items: {
          type: 'object',
          properties: {
            old_string: { type: 'string' },
            new_string: { type: 'string' },
            replace_all: { type: 'boolean' }
          },
          required: ['old_string', 'new_string']
        }
      },
      anchor_edits: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            start_anchor: { type: 'string', description: 'e.g. 12#K9.' },
            end_anchor: { type: 'string', description: 'Inclusive, omit on insert.' },
            mode: {
              type: 'string',
              enum: ['replace', 'insert_before', 'insert_after', 'delete'],
              description: 'Default replace.'
            },
            new_string: { type: 'string', description: 'Text (required unless delete).' }
          },
          required: ['start_anchor']
        }
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'edit',
      mutates: true,
      parallelSafe: false,
      cacheable: false,
      modifiesFiles: true
    }
  }

  getTargetPaths(args: Record<string, unknown>): ToolTargetRef[] {
    if (typeof args.path !== 'string' || !args.path.trim()) return []
    return [{ path: args.path.trim(), isFile: true, isMutation: true }]
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : ''
    return {
      label: 'Редактирую',
      ...(rawPath ? { targetName: rawPath } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы edit_file должны быть JSON-объектом.'
    if (typeof args.path !== 'string' || !args.path.trim()) {
      const pathAlias = typeof args.file_path === 'string' || typeof args.file === 'string'
        ? " (используйте имя поля 'path')"
        : ''
      return `Ошибка: поле path обязательно и не должно быть пустым${pathAlias}.`
    }

    const hasSingle = args.old_string !== undefined || args.new_string !== undefined
    const isEmptyArray = (v: unknown): boolean => Array.isArray(v) && v.length === 0
    const hasBatch = args.edits !== undefined && !(isEmptyArray(args.edits) && (hasSingle || (args.anchor_edits !== undefined && !isEmptyArray(args.anchor_edits))))
    const hasAnchors = args.anchor_edits !== undefined && !(isEmptyArray(args.anchor_edits) && (hasSingle || hasBatch))
    const modeCount = [hasSingle, hasBatch, hasAnchors].filter(Boolean).length

    if (modeCount === 0) {
      const aliasHints: string[] = []
      if (args.content !== undefined) aliasHints.push("поле 'content' предназначено для write_file")
      if (args.old_text !== undefined || args.new_text !== undefined) aliasHints.push("используйте 'old_string'/'new_string' вместо 'old_text'/'new_text'")
      if (args.search !== undefined || args.replace !== undefined) aliasHints.push("используйте 'old_string'/'new_string' вместо 'search'/'replace'")
      const extraHint = aliasHints.length > 0 ? ` (${aliasHints.join('; ')})` : ''
      return `Ошибка: укажите old_string + new_string, либо edits, либо anchor_edits${extraHint}.`
    }
    if (modeCount > 1) {
      return 'Ошибка: выберите один режим правки (old_string/new_string, edits или anchor_edits) за вызов.'
    }

    if (hasSingle) {
      if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
        return 'Ошибка: поля old_string и new_string должны быть строками.'
      }
      if (!args.old_string) {
        return 'Ошибка: old_string не должен быть пустым.'
      }
    }

    if (hasBatch) {
      if (!Array.isArray(args.edits) || args.edits.length === 0 || !args.edits.every(isStringEditRecord)) {
        return 'Ошибка: edits должен быть непустым массивом объектов { old_string, new_string }.'
      }
    }

    if (hasAnchors) {
      if (!Array.isArray(args.anchor_edits) || args.anchor_edits.length === 0 || !args.anchor_edits.every(isAnchorEditRecord)) {
        return 'Ошибка: anchor_edits должен быть непустым массивом объектов { start_anchor, ... }.'
      }
    }

    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    const args = parseToolArgs(argumentsJson)
    if (!args || this.validate(argumentsJson)) return this.executeLocked(argumentsJson, blackboard, abortSignal)
    const targets = [args.path].filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    return withFileMutationLock(blackboard, targets, () => this.executeLocked(argumentsJson, blackboard, abortSignal))
  }

  private async executeLocked(argumentsJson: string, blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    abortSignal?.throwIfAborted()
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      return { formattedContent: valErr || 'Ошибка параметров edit_file.', error: true }
    }

    const rawPath = (args.path as string).trim()
    const target = await resolveAndInspectPath(blackboard, rawPath)

    let stat
    try {
      stat = await fs.stat(target.actualPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          formattedContent: await formatMissingPathError('файл', target, rawPath, {
            kind: 'file',
            extraHint: 'Для создания нового файла используйте write_file.'
          }),
          error: true
        }
      }
      return { formattedContent: `Ошибка доступа к '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`, error: true }
    }

    if (!stat.isFile()) {
      return { formattedContent: `Ошибка: '${target.displayPath}' не является файлом.`, error: true }
    }
    if (await isBinaryFile(target.actualPath)) {
      return { formattedContent: `Ошибка: бинарный файл '${target.displayPath}' нельзя редактировать как текст.`, error: true }
    }

    const freshErr = await ensureFreshForEdit(blackboard, target.actualPath, target.displayPath, true)
    if (freshErr) {
      return { formattedContent: freshErr, error: true }
    }

    const bytes = await fs.readFile(target.actualPath)
    let decoded
    try {
      decoded = detectLineEndingAndBom(bytes)
    } catch (err) {
      return { formattedContent: `Ошибка чтения '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`, error: true }
    }

    let nextLf = decoded.text
    let appliedNote = ''

    if (Array.isArray(args.anchor_edits)) {
      const normalizedAnchors = (args.anchor_edits as Array<AnchorEditInput & { new_string?: string }>).map(item => ({
        start_anchor: item.start_anchor,
        ...(item.end_anchor !== undefined ? { end_anchor: item.end_anchor } : {}),
        ...(item.mode !== undefined ? { mode: item.mode } : {}),
        ...(item.new_string !== undefined
          ? { new_content: item.new_string }
          : item.new_content !== undefined
            ? { new_content: item.new_content }
            : {})
      }))
      const lines = decoded.text === '' ? [] : decoded.text.split('\n')
      const res = applyAnchorEdits(lines, normalizedAnchors)
      if (!res.ok) return { formattedContent: res.error, error: true }
      nextLf = res.lines.join('\n')
      appliedNote = `применено якорей: ${res.applied}`
    } else {
      const edits: StringEditInput[] = Array.isArray(args.edits)
        ? (args.edits as StringEditInput[])
        : [{
            old_string: args.old_string as string,
            new_string: args.new_string as string,
            replace_all: args.replace_all === true
          }]
      const res = applyStringEdits(decoded.text, edits)
      if (!res.ok) return { formattedContent: res.error, error: true }
      nextLf = res.content
      const fuzzyUsed = res.strategies.filter(s => s !== 'exact')
      appliedNote = `замен: ${res.replacements}${fuzzyUsed.length ? ` (fuzzy: ${fuzzyUsed.join(', ')})` : ''}`
    }

    if (decoded.bom && nextLf.startsWith('\uFEFF')) nextLf = nextLf.slice(1)
    if (nextLf === decoded.text) {
      return {
        formattedContent: `Файл '${target.displayPath}' не изменился после применения правки.`,
        success: true,
        data: {
          toolIcon: 'patch',
          filePath: target.displayPath,
          changed: false,
          diff: { additions: 0, deletions: 0, hunks: [] }
        }
      }
    }

    const outBuffer = applyLineEndingAndBom(nextLf, decoded.eol, decoded.bom)
    const isPersonalPrompt = isPersonalPromptTarget(blackboard, target.actualPath)
    if (isPersonalPrompt && outBuffer.length > MAX_USER_PROMPT_BYTES) {
      return {
        formattedContent: `Ошибка: личный промпт не должен превышать ${MAX_USER_PROMPT_BYTES} байт (получилось ${outBuffer.length} байт). Сократите или объедините старые пункты и повторите правку.`,
        error: true
      }
    }
    const json = validateJsonEdit(target.relPath, decoded.text, outBuffer)
    if (json?.error) return json.error
    abortSignal?.throwIfAborted()
    const newSha = await writeFileAtomic(target.actualPath, outBuffer)
    await markFileRead(blackboard, target.actualPath, newSha)

    const diff = buildFileDiff(target.displayPath, decoded.text, nextLf)
    const diag = isPersonalPrompt ? null : json ? json.diagnostics
      : await collectPostEditDiagnostics(target.workspaceRoot, target.relPath, target.external, abortSignal)
    const diagNote = formatDiagnosticsNote(diag)

    return {
      formattedContent: diff
        ? `Файл обновлён: ${target.displayPath} (${appliedNote}, +${diff.summary.additions}/-${diff.summary.deletions})\n\n${diff.unifiedDiff}${diagNote}`
        : `Файл обновлён: ${target.displayPath} (${appliedNote}). Подробное сравнение недоступно.${diagNote}`,
      success: true,
      data: {
        toolIcon: 'patch',
        filePath: target.displayPath,
        changed: true,
        ...(diff ? { diff: diff.summary } : {}),
        diagnosticsCount: diag?.count ?? 0
      }
    }
  }
}
