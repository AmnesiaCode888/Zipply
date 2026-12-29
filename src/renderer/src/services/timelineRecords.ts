import type { PersistedBlock, PersistedChatMessage, PersistedToolBlock, PersistedToolType } from '../../../shared/chatSession'
import { changeForResult, replyChange, type ReplyChange } from './replyEdits'

/** Typed display data lives apart from the translated labels and rendered Markdown.
 * Keep optional extensions on the existing envelopes. Older clients can still read them.
 */
export interface ActionTargets {
  filePaths?: string[]
  sourceUrl?: string
  diagnosticsCount?: number
  change?: ReplyChange
}

export type ActivityRecord = PersistedToolBlock['tool'] & ActionTargets & {
  toolName?: string
  displayIcon?: string
}
export interface ActionInput extends ActionTargets {
  label: string
  target?: string
  id?: string
  toolName?: string
  status?: ActivityRecord['status']
  type?: PersistedToolType
}

const actions = new WeakMap<Element, ActivityRecord>()
const blocks = new WeakMap<Element, PersistedBlock>()
const messages = new WeakMap<Element, PersistedChatMessage>()

export const actionFor = (node: Element): ActivityRecord | undefined => actions.get(node)
export const blockFor = (node: Element): PersistedBlock | undefined => blocks.get(node)
export const messageFor = (node: Element): PersistedChatMessage | undefined => messages.get(node)
export function rememberBlock(node: Element, block: PersistedBlock): void { blocks.set(node, block) }
export function rememberMessage(node: Element, value: PersistedChatMessage): void { messages.set(node, value) }

const kinds: Record<string, PersistedToolType> = {
  read_file: 'file_read', write_file: 'file_edit', edit_file: 'file_edit', delete_file: 'file_edit',
  web_fetch: 'search', web_search: 'search', find_files: 'search', grep_files: 'search',
  terminal: 'terminal', verify: 'terminal', list_dir: 'folder', move_file: 'folder'
}
const icons: Record<string, PersistedToolType> = {
  document: 'file_read', image: 'file_read', edit: 'file_edit', patch: 'file_edit',
  search: 'search', preview: 'search', terminal: 'terminal', folder: 'folder'
}

export function webAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value)) return
  try {
    const url = new URL(value)
    if (!url.username && !url.password && (url.protocol === 'https:' || url.protocol === 'http:')) return url.href
  } catch { /* No navigation for incomplete source addresses. */ }
  return undefined
}

export function fileTargets(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return
  const paths = value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0 &&
    v.length <= 32768 && !/[\u0000\r\n*?]/.test(v) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v))
  if (paths.length) return [...new Set(paths)]
  return undefined
}

/** A comma is legal in a filename. Only a structured result establishes a batch. */
export function actionResult(toolName: string, value: unknown): ActionTargets {
  if (!value || typeof value !== 'object') return {}
  const data = value as Record<string, unknown>
  const sourceUrl = toolName === 'web_fetch' ? webAddress(data.url) : undefined
  const change = changeForResult(toolName, data)
  let filePaths: string[] | undefined
  if (['read_file', 'edit_file', 'write_file'].includes(toolName)) {
    const paths = Array.isArray(data.ranges) ? data.ranges.map(r => r?.path) : []
    if (Array.isArray(data.imagePaths)) paths.push(...data.imagePaths)
    filePaths = fileTargets(data.filePaths) ?? fileTargets([data.filePath, ...paths])
  }
  if (change && change.status !== 'deleted') filePaths = [change.path]
  return { ...(filePaths ? { filePaths } : {}), ...(sourceUrl ? { sourceUrl } : {}), ...(change ? { change } : {}) }
}

export function rememberAction(node: Element, input: ActionInput, iconClass: string): ActivityRecord {
  const prior = actions.get(node)
  const icon = iconClass.replace(/^icon-/, '')
  const name = input.toolName ?? prior?.toolName
  const type = input.type ?? prior?.type ??
    (name && Object.hasOwn(kinds, name) ? kinds[name] : Object.hasOwn(icons, icon) ? icons[icon] : 'thinking')
  const record: ActivityRecord = {
    ...prior,
    id: input.id || prior?.id || crypto.randomUUID(),
    type,
    ...(name ? { toolName: name } : {}),
    label: input.label,
    targetName: input.target,
    displayIcon: icon,
    // Restored records may not say how the operation ended. Keep this
    // distinction when saving them again instead of inferring success.
    status: 'status' in input ? input.status : prior?.status ?? 'completed'
  }
  if (input.sourceUrl) record.sourceUrl = webAddress(input.sourceUrl)
  if (input.filePaths) record.filePaths = fileTargets(input.filePaths)
  if (input.change) record.change = replyChange(input.change)
  if (icon === 'plan' || icon === 'code' || icon === 'branch' || icon === 'plugins') record.icon = icon
  actions.set(node, record)
  return record
}

export function restoreAction(tool: ActivityRecord): ActionInput {
  const filePaths = fileTargets(tool.filePaths)
  const sourceUrl = webAddress(tool.sourceUrl)
  const change = replyChange(tool.change) ?? (tool.type === 'file_edit' && tool.diff &&
      tool.status !== 'running' && tool.status !== 'error'
    ? replyChange({ path: filePaths?.[0] || (!tool.targetName?.includes(',') && tool.targetName),
        status: tool.toolName === 'delete_file' ? 'deleted' : 'modified' })
    : undefined)
  return {
    id: tool.id, type: tool.type, label: tool.label, status: tool.status,
    ...(change ? { change } : {}),
    ...(typeof tool.toolName === 'string' ? { toolName: tool.toolName } : {}),
    ...(tool.targetName ? { target: tool.targetName } : {}),
    ...(filePaths ? { filePaths } : {}), ...(sourceUrl ? { sourceUrl } : {})
  }
}

export function storedIcon(tool: ActivityRecord): string | undefined {
  const name = tool.displayIcon
  if (typeof name === 'string' && /^(?:document|image|preview|search|folder|terminal|code|branch|edit|patch|plan|plugins|close|thinking)$/.test(name)) {
    return 'icon-' + name
  }
  return tool.icon ? 'icon-' + tool.icon : undefined
}

/** Preserve extensions written by newer clients, without retaining old tool
 * history on several assistant messages or leaking it into the visible prompt. */
export function saveMessage(node: Element, next: PersistedChatMessage): PersistedChatMessage {
  const prior = messages.get(node)
  if (prior) {
    const { agentHistory: _history, content: _content, blocks: _blocks, pollVotes: _votes,
      attachments: _files, segments: _segments, checkpointId: _checkpoint, historyLength: _length, ...meta } = prior
    next = { ...meta, ...next, id: prior.id }
  }
  messages.set(node, next)
  return next
}

export function saveBlock(node: Element, next: PersistedBlock): PersistedBlock {
  const prior = blocks.get(node)
  if (prior?.type === next.type) {
    next = { ...prior, ...next, id: prior.id } as PersistedBlock
    if (prior.type === 'tool' && next.type === 'tool') next.tool = { ...prior.tool, ...next.tool, id: prior.tool.id }
  }
  blocks.set(node, next)
  return next
}
