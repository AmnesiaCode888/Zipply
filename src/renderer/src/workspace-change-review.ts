import type { WorkspaceChangeEntry, WorkspaceChangesSummary, WorkspaceFileDiff } from '../../shared/workspaceChanges'
import { askDecision, type Decision } from './decision-dialog'
import { workspacePathKey } from './services/workspaceContext'

type Review = {
  root: HTMLElement
  sessionId: string
  folder: string
  signal: AbortSignal
  hasDraft?: (path: string, root: string) => boolean
}

type Entry = WorkspaceChangeEntry
type Summary = WorkspaceChangesSummary

const changed = 'Список изменений обновился. Проверьте файлы и повторите действие.'
const entryKey = (entry: Entry): string => JSON.stringify([
  entry.path, entry.oldPath, entry.scope, entry.status, entry.added, entry.removed, entry.isBinary
])
const fingerprint = (summary: Summary): string => JSON.stringify([
  summary.mode, summary.repoRoot, summary.branch, summary.entries.map(entryKey).sort()
])
const paths = (entries: Entry[]): string[] => Array.from(new Set(entries.map(entry => entry.path))).sort()
const title = (entry: Entry): string => entry.oldPath ? entry.oldPath + ' → ' + entry.path : entry.path
const current = (session: Review): boolean => !session.signal.aborted && session.root.isConnected &&
  !session.root.closest('[hidden], [inert]')

function decide(session: Review, question: Decision): Promise<boolean> {
  if (!current(session)) return Promise.resolve(false)
  return askDecision({ ...question, signal: session.signal, ownerDocument: session.root.ownerDocument })
}

async function list(session: Review, includeNoise: boolean): Promise<Summary> {
  const result = await window.api!.changes!.getSummary(session.sessionId, session.folder, includeNoise)
  if (!result.data) throw new Error(result.error || 'Не удалось проверить изменённые файлы.')
  if (result.data.truncated) throw new Error('Список изменений неполный. Проверьте состав файлов в Git.')
  return result.data
}

/** Read the full index even when service files are hidden in the visible list.
 * The current bridge exposes path summaries, not an atomic index transaction.
 * Check the index again after confirmation and after staging, without ever
 * trying to roll back somebody else's concurrent staging. */
export async function reviewedCommit(session: Review, visible: Summary, message: string) {
  const api = window.api!.changes!
  const before = await list(session, true)
  if (!current(session)) return
  if (before.mode !== 'git' || before.branch !== visible.branch) throw new Error(changed)
  const staged = before.entries.filter(entry => entry.scope === 'staged')
  const autoStage = staged.length === 0
  const proposed = autoStage ? visible.entries : staged
  const knownEntries = new Set(before.entries.map(entryKey))
  if (proposed.length === 0 || (autoStage && (visible.truncated ||
    proposed.some(entry => entry.scope !== 'unstaged' || !knownEntries.has(entryKey(entry)))))) {
    throw new Error(changed)
  }
  if (before.entries.some(entry => entry.status === 'conflicted')) {
    throw new Error('Сначала разрешите конфликты Git.')
  }

  const details = [autoStage
    ? 'В индексе нет файлов. Сначала Git добавит перечисленные изменения, затем создаст коммит.'
    : 'В коммит попадут подготовленные изменения. Остальные правки в рабочей папке сохранятся отдельно.']
  if (proposed.some(entry => session.hasDraft?.(entry.path, session.folder))) {
    details.push('Несохранённые правки редактора не войдут в коммит.')
  }
  if (before.repoRoot && workspacePathKey(before.repoRoot) !== workspacePathKey(session.folder)) {
    details.push('Открыта подпапка репозитория. Git также включит подготовленные файлы вне неё. Здесь они не видны.')
  }
  if (!await decide(session, {
    title: 'Перед коммитом', subject: message, paths: proposed.map(title),
    detail: details.join(' '), confirm: autoStage ? 'Подготовить и создать' : 'Создать коммит'
  }) || !current(session)) return

  const checked = await list(session, true)
  if (!current(session)) return
  if (fingerprint(before) !== fingerprint(checked)) throw new Error(changed)
  if (autoStage) {
    const requested = paths(proposed)
    const result = await api.stage(session.folder, requested)
    if (result.error) throw new Error(result.error)
    if (!current(session)) return
    const after = await list(session, true)
    const included = paths(after.entries.filter(entry => entry.scope === 'staged'))
    if (!current(session)) return
    if (after.mode !== 'git' || after.branch !== before.branch || after.repoRoot !== before.repoRoot ||
        JSON.stringify(requested) !== JSON.stringify(included)) {
      throw new Error('Состав индекса изменился. Коммит не создан. Проверьте подготовленные файлы.')
    }
  }
  return api.commit(session.folder, message)
}

function protectDrafts(session: Review, entries: Entry[]): void {
  if (entries.some(item => session.hasDraft?.(item.path, session.folder))) {
    throw new Error('В редакторе есть несохранённые правки. Сохраните их или закройте файл перед откатом.')
  }
}

export async function reviewedDiscard(session: Review, entry?: Entry, fragment?: { index: number; diff: WorkspaceFileDiff }) {
  const api = window.api!.changes!
  const { sessionId, folder } = session
  const before = await list(session, Boolean(entry))
  if (!current(session)) return {}
  const entries = entry ? [entry] : before.entries
  if (!entries.length || (entry && !before.entries.some(item => entryKey(item) === entryKey(entry)))) throw new Error(changed)
  protectDrafts(session, entries)
  const hunk = fragment?.diff.hunks.find(item => item.index === fragment.index)
  const warning = fragment ? 'Правки в этом фрагменте будут потеряны.'
    : entries.some(item => item.status === 'untracked' || item.status === 'added')
      ? 'Новые файлы могут быть удалены. Остальные перечисленные изменения будут потеряны.'
      : entries.some(item => item.scope === 'staged')
        ? 'Откат затронет индекс и рабочие копии файлов, включая правки после подготовки.'
        : 'Перечисленные правки в рабочей папке будут потеряны.'
  if (fragment && !hunk) throw new Error(changed)
  if (!await decide(session, {
    title: fragment ? 'Откатить фрагмент?' : entry ? 'Откатить изменения файла?' : 'Откатить изменения?',
    subject: hunk?.header, detail: warning, paths: Array.from(new Set(entries.map(title))),
    danger: true, confirm: 'Откатить'
  }) || !current(session)) return {}

  const checked = await list(session, Boolean(entry))
  if (!current(session)) return {}
  if (fingerprint(before) !== fingerprint(checked)) throw new Error(changed)
  protectDrafts(session, entries)
  if (fragment && entry) {
    const res = await api.getFileDiff(sessionId, folder, entry.path, entry.scope, entry.status)
    if (!current(session)) return {}
    const next = res.data?.hunks.find(item => item.index === fragment.index)
    if (!next || next.header !== hunk?.header || JSON.stringify(next.lines) !== JSON.stringify(hunk.lines)) {
      throw new Error('Фрагмент изменился. Проверьте сравнение ещё раз.')
    }
    protectDrafts(session, entries)
    return api.revertHunk(sessionId, folder, entry.path, entry.scope, fragment.index)
  }
  return entry ? api.discard(sessionId, folder, entry.path, entry.scope, entry.status)
    : api.discardAll!(sessionId, folder, false)
}
