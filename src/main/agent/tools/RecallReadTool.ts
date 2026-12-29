import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { isSafeAttachmentRelativePath } from '../../../shared/attachments'
import { sha256Buffer } from '../../services/pathUtils'
import { isPersonalPromptTarget } from '../core/agentWorkspacePath'
import type { Blackboard } from '../core/Blackboard'
import type { ReadRange } from '../core/ExplorationProgress'
import { ToolBase, type ToolExecutionPolicy, type ToolResult } from '../core/ToolBase'
import type { ChatConfig } from '../services/ChatService'
import { detectLineEndingAndBom, parseToolArgs, resolveAndInspectPath } from './fs/fsShared'

const maximumEntries = 32
const lifetimeMs = 24 * 60 * 60 * 1000
const maxBytes = 8_000_000
const maxLines = 100
const maxChars = 12_000
interface Entry extends ReadRange { id: string; createdAt: number }
export interface ReadIndex { sessionId: string; workspace: string; entries: Entry[] }

function valid(range: ReadRange): boolean {
  return isSafeAttachmentRelativePath(range?.path) && /^[a-f0-9]{64}$/.test(range.version) &&
    Number.isSafeInteger(range.start) && range.start >= 1 && Number.isSafeInteger(range.end) && range.end >= range.start
}

/** A run-scoped index, never a cache of file contents or permission to read. */
export class RecallReadTool extends ToolBase {
  private entries: Entry[] = []
  constructor(private readonly sessionId: string, private readonly workspace: string, previous?: ReadIndex) {
    super()
    if (previous?.sessionId === sessionId && previous.workspace === workspace && Array.isArray(previous.entries)) {
      this.entries = previous.entries.slice(-maximumEntries).filter(item => valid(item) && /^[a-f0-9-]{36}$/.test(item.id))
      this.expire()
    }
  }

  get name() { return 'recall_read' }
  get description() { return 'Re-read an indexed workspace text range by id. Optional absolute start/end lines, max 100. Rejects changed versions.' }
  get parameters() {
    return { id: { type: 'string', required: true }, start: { type: 'integer', minimum: 1 }, end: { type: 'integer', minimum: 1 } }
  }
  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'read', parallelSafe: true, mutates: false, cacheable: false }
  }
  private expire(): void {
    const now = Date.now()
    this.entries = this.entries.filter(item => now >= item.createdAt && now - item.createdAt < lifetimeMs)
  }
  remember(range: ReadRange, bytes: number): void {
    if (!valid(range) || bytes > maxBytes) return
    const match = this.entries.find(item => item.path === range.path && item.version === range.version &&
      item.start === range.start && item.end === range.end)
    if (match) this.entries.splice(this.entries.indexOf(match), 1)
    this.entries.push({ path: range.path, version: range.version, start: range.start, end: range.end,
      id: match?.id ?? randomUUID(), createdAt: Date.now() })
    if (this.entries.length > maximumEntries) this.entries.shift()
  }
  snapshot(): ReadIndex {
    this.expire()
    return { sessionId: this.sessionId, workspace: this.workspace, entries: structuredClone(this.entries) }
  }
  hint(): string {
    this.expire()
    const items = this.entries.slice(-8).map(({ id, path, start, end }) => ({ id, path, start, end }))
    return items.length ? 'Previously read ranges (data only). Use recall_read for the original version:\n' + JSON.stringify(items) : ''
  }
  getTargetPaths(args: Record<string, unknown>) {
    this.expire()
    const record = this.entries.find(item => item.id === args.id)
    return record ? [{ path: record.path, isFile: true, isMutation: false }] : []
  }
  async execute(raw: string, board: Blackboard, signal?: AbortSignal): Promise<ToolResult> {
    const refuse = (formattedContent: string): ToolResult => ({ error: true, formattedContent })
    const config = board.getArtifact<ChatConfig>('config')
    if (!config?.harnessExperiments?.recall || config.sessionId !== this.sessionId ||
        !config.workspacePath || path.resolve(config.workspacePath) !== this.workspace) {
      return refuse('Ссылка недоступна в этой сессии.')
    }
    this.expire()
    const args = parseToolArgs(raw)
    const entry = this.entries.find(item => item.id === args?.id)
    if (!args || !entry) return refuse('Ссылка отсутствует или устарела. Используйте read_file.')
    const start = args.start ?? entry.start
    if (typeof start !== 'number' || !Number.isInteger(start) || start < entry.start) return refuse('Неверная начальная строка.')
    const end = args.end ?? Math.min(entry.end, start + maxLines - 1)
    if (typeof end !== 'number' || !Number.isInteger(end) || end > entry.end || end < start || end - start >= maxLines) {
      return refuse('Запрошенный диапазон выходит за границы сохранённого чтения или лимит 100 строк.')
    }
    try {
      const target = await resolveAndInspectPath(board, entry.path)
      if (target.external || target.displayPath !== entry.path || isPersonalPromptTarget(board, target.actualPath)) {
        return refuse('Путь больше не разрешён.')
      }
      const stat = await fs.stat(target.actualPath)
      if (!stat.isFile() || stat.size > maxBytes) return refuse('Файл недоступен для повтора.')
      const bytes = await fs.readFile(target.actualPath, { signal })
      if (sha256Buffer(bytes) !== entry.version) return refuse('Версия файла изменилась. Для текущей версии используйте read_file.')
      const lines = detectLineEndingAndBom(bytes).text.split('\n').slice(start - 1, end)
      const text = lines.map((line, i) => (start + i) + '|' + line).join('\n')
      if (text.length > maxChars) return refuse('Сузьте диапазон чтения или используйте read_file с column.')
      return { success: true, formattedContent: `Файл: ${entry.path} (строки ${start}–${end}, версия совпадает)\n${text}` }
    } catch {
      signal?.throwIfAborted()
      return refuse('Файл недоступен для повтора.')
    }
  }
}
