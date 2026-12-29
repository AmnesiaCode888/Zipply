import { mountReplyChanges } from './workspace-reply-changes'
import { controlIcon } from './control-icon'
import { askDecision } from './decision-dialog'
import { reviewedCommit, reviewedDiscard } from './workspace-change-review'
import { changeBadge } from './workspace-change-badge'
import type { WorkspaceChangeEntry, WorkspaceChangesSummary, WorkspaceFileDiff } from '../../shared/workspaceChanges'
import { getActiveWorkspaceContext, subscribeWorkspaceContext, type ActiveWorkspaceContext } from './services/workspaceContext'
import { renderPathBadgeIcon, type MountedViewHandle } from './workspace-diff-view'
import { renderWorkspaceDiffViewer } from './workspace-comparison'
import { moreButton } from './workspace-buttons'
import type { ContextMenuEntry } from './context-menu'

export interface WorkspaceChangesViewOptions {
  owner?: ActiveWorkspaceContext
  hasDraft?: (path: string, root: string) => boolean
  onOpenFile?: (filePath: string) => void
  onCountChange?: (count: number) => void
}

export interface WorkspaceChangesViewHandle extends MountedViewHandle {
  refresh: () => Promise<void>
  revealReply?: (row: HTMLElement) => void
}

function splitPathParts(relPath: string): { name: string; dir: string } {
  const norm = relPath.replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/')
  if (idx === -1) return { name: norm, dir: '' }
  return { name: norm.slice(idx + 1), dir: norm.slice(0, idx) }
}

function pluralFiles(count: number): string {
  const mod10 = count % 10
  const mod100 = count % 100
  if (mod10 === 1 && mod100 !== 11) return `${count} файл`
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} файла`
  return `${count} файлов`
}

export function mountWorkspaceChangesView(
  container: HTMLElement,
  opts: WorkspaceChangesViewOptions = {}
): WorkspaceChangesViewHandle {
  let destroyed = false
  let context = opts.owner ?? getActiveWorkspaceContext()
  let includeNoise = false
  let summary: WorkspaceChangesSummary | null = null
  let selectedEntryId: string | null = null
  let selectedDiff: WorkspaceFileDiff | null = null
  let diffExpanded = false
  let split = false
  const desktop = Boolean(opts.owner)
  let diffError = ''
  let listError = ''
  let commitMessage = ''
  let commitFeedback = ''
  let commitFeedbackError = false
  let watchedFolder: string | undefined
  let summarySeq = 0
  let diffSeq = 0
  let refreshTimer: number | undefined
  let reviewLifetime = new AbortController()
  let isCommitting = false
  let changing = false

  const review = () => ({
    sessionId: context.sessionId, folder: context.folderPath!, root,
    signal: reviewLifetime.signal, hasDraft: opts.hasDraft
  })

  const root = document.createElement('div')
  root.className = 'ws-changes'
  const mainSlot = document.createElement('div')
  mainSlot.className = 'ws-changes-main'
  const footerSlot = document.createElement('div')
  footerSlot.className = 'ws-changes-footer'
  footerSlot.hidden = true

  const commitBar = document.createElement('form')
  commitBar.className = 'ws-commit-bar'
  commitBar.hidden = true

  const commitInput = document.createElement('input')
  commitInput.type = 'text'
  commitInput.className = 'ws-commit-input'
  commitInput.placeholder = 'Сообщение коммита…'
  commitInput.ariaLabel = 'Сообщение коммита'

  const commitSubmitBtn = document.createElement('button')
  commitSubmitBtn.type = 'submit'
  commitSubmitBtn.className = 'ws-btn ws-btn-primary'
  commitSubmitBtn.textContent = 'Коммит'
  commitSubmitBtn.disabled = true

  const commitNotice = document.createElement('div')
  commitNotice.className = 'ws-inline-notice'
  commitNotice.hidden = true
  commitNotice.role = 'status'

  const syncCommitUi = (): void => {
    const canShowCommitBar = Boolean(context.folderPath && summary?.mode === 'git' && summary.entries.length > 0)
    const stagedCount = summary?.entries.filter(e => e.scope === 'staged').length ?? 0
    commitBar.hidden = !canShowCommitBar
    if (commitInput.value !== commitMessage) {
      commitInput.value = commitMessage
    }
    commitInput.disabled = isCommitting
    mainSlot.ariaBusy = String(changing || isCommitting)
    commitSubmitBtn.disabled = !canShowCommitBar || changing || isCommitting || !commitMessage.trim()
    commitSubmitBtn.textContent = isCommitting ? 'Проверяем…' : 'Коммит'
    commitSubmitBtn.title = stagedCount > 0
      ? `Закоммитить подготовленные (${stagedCount})`
      : 'Проверить файлы перед подготовкой и коммитом'

    if (commitFeedback && context.folderPath) {
      commitNotice.hidden = false
      commitNotice.dataset.kind = commitFeedbackError ? 'error' : 'info'
      commitNotice.textContent = commitFeedback
    } else {
      commitNotice.hidden = true
      commitNotice.textContent = ''
    }
    footerSlot.hidden = commitBar.hidden && commitNotice.hidden
  }

  commitInput.addEventListener('input', () => {
    commitMessage = commitInput.value
    syncCommitUi()
  })

  commitBar.addEventListener('submit', async event => {
    event.preventDefault()
    const trimmed = commitMessage.trim()
    if (!summary?.entries.length || summary.mode !== 'git' || !context.folderPath || !trimmed ||
        isCommitting || changing || !window.api?.changes?.commit) return
    const target = review()
    isCommitting = true
    commitFeedback = ''
    commitFeedbackError = false
    syncCommitUi()
    try {
      const result = await reviewedCommit(target, summary, trimmed)
      if (!result || target.signal.aborted) return
      if (result.error) throw new Error(result.error)
      commitMessage = ''
      commitFeedback = result.data?.sha ? `Коммит ${result.data.sha} создан` : 'Коммит создан'
    } catch (error) {
      if (target.signal.aborted) return
      commitFeedback = error instanceof Error ? error.message : 'Не удалось создать коммит.'
      commitFeedbackError = true
    } finally {
      if (!target.signal.aborted) {
        isCommitting = false
        syncCommitUi()
        if (root.ownerDocument.activeElement === root.ownerDocument.body) commitInput.focus({ preventScroll: true })
        void refresh()
      }
    }
  })

  commitBar.append(commitInput, commitSubmitBtn)
  footerSlot.append(commitBar, commitNotice)
  root.append(mainSlot, footerSlot)
  container.replaceChildren(root)
  const replies = opts.owner ? mountReplyChanges(root, opts.owner.sessionId, opts.onOpenFile) : undefined

  const syncWatch = (folderPath?: string): void => {
    const clean = folderPath?.trim() || undefined
    if (watchedFolder === clean) return
    if (watchedFolder) {
      window.api?.changes?.unwatch?.(watchedFolder)
    }
    watchedFolder = clean
    if (watchedFolder) {
      window.api?.changes?.watch?.(watchedFolder)
    }
  }

  const loadDiffForEntry = async (entry: WorkspaceChangeEntry): Promise<void> => {
    const folderPath = context.folderPath
    if (!folderPath || !window.api?.changes) return
    const req = ++diffSeq
    diffError = ''
    try {
      const res = await window.api.changes.getFileDiff(context.sessionId, folderPath, entry.path, entry.scope, entry.status)
      if (destroyed || req !== diffSeq) return
      if (res.error || !res.data) {
        selectedDiff = null
        diffError = res.error || 'Не удалось загрузить сравнение.'
      } else {
        selectedDiff = res.data
      }
      render()
    } catch (err) {
      if (destroyed || req !== diffSeq) return
      selectedDiff = null
      diffError = err instanceof Error ? err.message : 'Ошибка загрузки сравнения.'
      render()
    }
  }

  const refresh = async (): Promise<void> => {
    const folderPath = context.folderPath
    const req = ++summarySeq
    if (!folderPath || !window.api?.changes?.getSummary) {
      summary = null
      selectedEntryId = null
      selectedDiff = null
      listError = folderPath ? 'Просмотр изменений недоступен в этом режиме.' : ''
      opts.onCountChange?.(0)
      render()
      return
    }
    try {
      const res = await window.api.changes.getSummary(context.sessionId, folderPath, includeNoise)
      if (destroyed || req !== summarySeq) return
      if (res.error || !res.data) {
        listError = res.error || 'Не удалось получить изменения.'
        summary = null
        opts.onCountChange?.(0)
        render()
        return
      }
      listError = ''
      summary = res.data
      opts.onCountChange?.(summary.totals.files)

      const entries = summary.entries
      const currentSelected = entries.find(item => item.id === selectedEntryId) ?? entries[0]
      if (currentSelected) {
        if (currentSelected.id !== selectedEntryId) selectedDiff = null
        selectedEntryId = currentSelected.id
        render()
        await loadDiffForEntry(currentSelected)
      } else {
        diffSeq++
        selectedEntryId = null
        selectedDiff = null
        diffExpanded = false
        render()
      }
    } catch (err) {
      if (destroyed || req !== summarySeq) return
      listError = err instanceof Error ? err.message : 'Ошибка чтения изменений.'
      summary = null
      opts.onCountChange?.(0)
      render()
    }
  }

  const scheduleRefresh = (): void => {
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
    refreshTimer = window.setTimeout(() => {
      refreshTimer = undefined
      void refresh()
    }, 140)
  }

  const runChangeOp = async (fn: () => Promise<{ error?: string }>): Promise<void> => {
    if (changing || isCommitting || destroyed || !root.isConnected) return
    const signal = reviewLifetime.signal
    changing = true
    syncCommitUi()
    try {
      const result = await fn()
      if (signal.aborted) return
      if (result?.error) throw new Error(result.error)
      await refresh()
    } catch (error) {
      if (!signal.aborted) {
        listError = error instanceof Error ? error.message : 'Операция не выполнена.'
        render()
      }
    } finally {
      if (!signal.aborted) {
        changing = false
        syncCommitUi()
      }
    }
  }

  const renderEntryRow = (entry: WorkspaceChangeEntry, mode: 'git' | 'session'): HTMLLIElement => {
    const li = document.createElement('li')
    li.className = 'ws-change-item'
    li.dataset.entry = entry.id

    const selectBtn = document.createElement('button')
    selectBtn.type = 'button'
    selectBtn.className = 'ws-change-row'
    selectBtn.dataset.active = String(entry.id === selectedEntryId)
    if (entry.id === selectedEntryId) selectBtn.ariaCurrent = 'true'

    const status = changeBadge(entry.status)

    const icon = renderPathBadgeIcon(entry.path)
    const { name, dir } = splitPathParts(entry.path)
    const textWrap = document.createElement('span')
    textWrap.className = 'ws-change-names'
    const nameEl = document.createElement('span')
    nameEl.className = 'ws-change-name'
    nameEl.textContent = name
    textWrap.append(nameEl)
    if (dir) {
      const dirEl = document.createElement('span')
      dirEl.className = 'ws-change-dir'
      dirEl.textContent = dir
      textWrap.append(dirEl)
    }

    const meta = document.createElement('span')
    meta.className = 'ws-change-meta'
    if (entry.touchedByChat) {
      const aiTag = document.createElement('span')
      aiTag.className = 'ws-ai-tag'
      aiTag.textContent = 'ИИ'
      aiTag.title = 'Изменено в этом чате'
      meta.append(aiTag)
    }
    if (entry.added !== null && entry.added > 0) {
      const addSpan = document.createElement('span')
      addSpan.className = 'ws-stat-add'
      addSpan.textContent = `+${entry.added}`
      meta.append(addSpan)
    }
    if (entry.removed !== null && entry.removed > 0) {
      const delSpan = document.createElement('span')
      delSpan.className = 'ws-stat-del'
      delSpan.textContent = `-${entry.removed}`
      meta.append(delSpan)
    }

    selectBtn.append(status, icon, textWrap, meta)
    selectBtn.title = entry.oldPath ? `Из «${entry.oldPath}» в «${entry.path}»` : entry.path
    selectBtn.addEventListener('click', () => {
      if (entry.id === selectedEntryId && selectedDiff && !diffError) {
        mainSlot.querySelector<HTMLElement>('.ws-diff-scroll')?.focus({ preventScroll: true })
        return
      }
      selectedEntryId = entry.id
      selectedDiff = null
      diffError = ''
      render()
      void loadDiffForEntry(entry)
    })

    const actions = document.createElement('div')
    actions.className = 'ws-change-row-actions'

    if (mode === 'git') {
      if (entry.scope === 'staged') {
        const unstageBtn = document.createElement('button')
        unstageBtn.type = 'button'
        unstageBtn.className = 'ws-mini-btn'
        unstageBtn.append(controlIcon('minus'))
        unstageBtn.title = 'Убрать из индекса'
        unstageBtn.ariaLabel = `Убрать ${entry.path} из индекса`
        unstageBtn.addEventListener('click', () => {
          void runChangeOp(() => window.api.changes!.unstage(context.folderPath!, [entry.path]))
        })
        actions.append(unstageBtn)
      } else {
        const stageBtn = document.createElement('button')
        stageBtn.type = 'button'
        stageBtn.className = 'ws-mini-btn'
        stageBtn.append(controlIcon('add'))
        stageBtn.title = 'Подготовить к коммиту (Stage)'
        stageBtn.ariaLabel = `Подготовить ${entry.path}`
        stageBtn.addEventListener('click', () => {
          void runChangeOp(() => window.api.changes!.stage(context.folderPath!, [entry.path]))
        })
        actions.append(stageBtn)
      }
    }

    const discardBtn = document.createElement('button')
    discardBtn.type = 'button'
    discardBtn.className = 'ws-mini-btn ws-mini-danger'
    discardBtn.append(controlIcon('revert'))
    discardBtn.title = 'Откатить изменения'
    discardBtn.ariaLabel = `Откатить ${entry.path}`
    discardBtn.addEventListener('click', () => void runChangeOp(() => reviewedDiscard(review(), entry)))
    actions.append(discardBtn)

    li.append(selectBtn, actions)
    return li
  }

  const renderSection = (title: string, entries: WorkspaceChangeEntry[], mode: 'git' | 'session'): HTMLElement => {
    const section = document.createElement('div')
    section.className = 'ws-changes-section'

    const head = document.createElement('div')
    head.className = 'ws-section-head'
    const label = document.createElement('span')
    label.textContent = `${title} (${entries.length})`
    head.append(label)

    if (mode === 'git' && title === 'Подготовлено' && entries.length > 0) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ws-link-btn'
      btn.textContent = 'Снять все'
      btn.addEventListener('click', () => {
        void runChangeOp(() => window.api.changes!.unstage(context.folderPath!, entries.map(e => e.path)))
      })
      head.append(btn)
    } else if (mode === 'git' && title !== 'Подготовлено' && entries.length > 0) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ws-link-btn'
      btn.textContent = 'Подготовить все'
      btn.addEventListener('click', () => {
        void runChangeOp(() => window.api.changes!.stage(context.folderPath!, entries.map(e => e.path)))
      })
      head.append(btn)
    }

    const list = document.createElement('ul')
    list.className = 'ws-changes-items'
    for (const entry of entries) {
      list.append(renderEntryRow(entry, mode))
    }

    section.append(head, list)
    return section
  }

  const commitMainRender = (children: HTMLElement[]): void => {
    const scroll = (selector: string) => mainSlot.querySelector<HTMLElement>(selector)
    const active = root.ownerDocument.activeElement as HTMLElement | null
    const focused = active && mainSlot.contains(active) ? active : null
    const prevEntry = focused?.closest<HTMLElement>('[data-entry]')?.dataset.entry
    const action = focused?.getAttribute('aria-label') || focused?.title
    const listTop = scroll('.ws-changes-list')?.scrollTop ?? 0
    const prevDiff = scroll('.ws-diff-scroll')
    const restore = selectedEntryId && selectedEntryId === mainSlot.dataset.comparison
    const top = restore ? prevDiff?.scrollTop : 0
    const left = restore ? prevDiff?.scrollLeft : 0
    const offsets = restore ? [...mainSlot.querySelectorAll('.ws-hunk-lines')].map(el => el.scrollLeft) : []
    mainSlot.dataset.comparison = selectedEntryId ?? ''
    mainSlot.replaceChildren(...children)
    const list = scroll('.ws-changes-list')
    if (list) list.scrollTop = listTop
    scroll('.ws-diff-scroll')?.scrollTo(left ?? 0, top ?? 0)
    if (offsets.some(Boolean)) mainSlot.querySelectorAll('.ws-hunk-lines').forEach((el, i) => { el.scrollLeft = offsets[i] ?? 0 })
    if (focused && !root.closest('[hidden], [inert]')) {
      const row = prevEntry && [...mainSlot.querySelectorAll<HTMLElement>('[data-entry]')]
        .find(el => el.dataset.entry === prevEntry)
      const candidates = [...(row || mainSlot).querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      const target = action && candidates.find(el => el.ariaLabel === action || el.title === action)
      const fallback = prevEntry ? (row && row.querySelector<HTMLElement>('.ws-change-row')) || scroll('.ws-change-row[aria-current]')
        : focused === prevDiff ? scroll('.ws-diff-scroll') : candidates.find(el => el.className === focused.className)
      ;(target || fallback)?.focus({ preventScroll: true })
    }
    syncCommitUi()
  }

  const render = (): void => {
    if (!context.folderPath) {
      const empty = document.createElement('div')
      empty.className = 'ws-empty-state'
      empty.textContent = 'Рабочая папка появится после первого сообщения или привязки проекта.'
      commitMainRender([empty])
      return
    }

    const bar = document.createElement('div')
    bar.className = 'ws-toolbar'

    const info = document.createElement('div')
    info.className = 'ws-toolbar-info'

    if (summary) {
      const modePill = document.createElement('span')
      modePill.className = 'ws-mode-pill'
      if (summary.mode === 'git') {
        const branchIcon = document.createElement('span')
        branchIcon.className = 'ui-icon pack-icon icon-branch'
        branchIcon.ariaHidden = 'true'
        const branchText = document.createElement('span')
        branchText.textContent = summary.branch || 'git'
        modePill.title = 'Рабочая папка Git · ' + (summary.repoRoot ?? context.folderPath)
        modePill.ariaLabel = 'Рабочая папка Git, ветка ' + branchText.textContent
        modePill.append(branchIcon, branchText)
      } else {
        modePill.textContent = desktop ? 'За задачу' : 'Сессия'
      }
      info.append(modePill)

      if (summary.totals.files > 0) {
        const stats = document.createElement('span')
        stats.className = 'ws-totals'
        stats.textContent = pluralFiles(summary.totals.files)
        info.append(stats)

        if (summary.totals.added > 0) {
          const add = document.createElement('span')
          add.className = 'ws-stat-add'
          add.textContent = `+${summary.totals.added}`
          info.append(add)
        }
        if (summary.totals.removed > 0) {
          const del = document.createElement('span')
          del.className = 'ws-stat-del'
          del.textContent = `-${summary.totals.removed}`
          info.append(del)
        }
      }
    }

    const controls = document.createElement('div')
    controls.className = 'ws-toolbar-actions'

    const extra: ContextMenuEntry[] = []
    const secondary = (label: string, action: () => void, danger = false): void => {
      if (desktop) {
        extra.push({ label, danger, action })
        return
      }
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'ws-btn ' + (danger ? 'ws-btn-danger-ghost' : 'ws-btn-ghost')
      button.textContent = label
      button.addEventListener('click', action)
      controls.append(button)
    }
    if (summary && (includeNoise || (summary.hiddenNoiseCount ?? 0) > 0)) {
      secondary(includeNoise ? 'Скрыть служебные' : 'Показать служебные (' + summary.hiddenNoiseCount + ')', () => {
        includeNoise = !includeNoise
        void refresh()
      })
    }
    if (summary?.mode === 'session' && summary.gitInstalled && !summary.hasGitFolder && window.api?.changes?.initRepo) {
      secondary('Создать репозиторий Git…', async () => {
        const { folder, signal } = review()
        if (await askDecision({
          title: 'Создать репозиторий Git?', subject: folder, signal, ownerDocument: root.ownerDocument,
          detail: 'В этой папке появится локальный репозиторий. Файлы останутся на месте.', confirm: 'Создать'
        }) && !signal.aborted && root.isConnected && !root.closest('[hidden], [inert]')) {
          void runChangeOp(() => window.api.changes!.initRepo(folder))
        }
      })
    }
    if (summary?.entries.length && window.api?.changes?.discardAll) {
      secondary('Откатить всё…', () => void runChangeOp(() => reviewedDiscard(review())), true)
    }

    const refreshBtn = document.createElement('button')
    refreshBtn.type = 'button'
    refreshBtn.className = 'ws-icon-btn'
    refreshBtn.title = 'Обновить изменения'
    refreshBtn.ariaLabel = 'Обновить изменения'
    refreshBtn.append(controlIcon('refresh'))
    refreshBtn.addEventListener('click', () => void refresh())
    controls.append(refreshBtn)
    if (extra.length) controls.append(moreButton('Действия с изменениями', () => extra))

    bar.append(info, controls)

    const children: HTMLElement[] = [bar]
    if (listError) {
      const errEl = document.createElement('div')
      errEl.className = 'ws-inline-notice'
      errEl.dataset.kind = 'error'
      errEl.role = 'alert'
      errEl.textContent = listError
      children.push(errEl)
    }

    if (!summary) {
      const loading = document.createElement('div')
      loading.className = 'ws-empty-state'
      loading.textContent = listError ? 'Не удалось загрузить изменения.' : 'Загрузка изменений…'
      children.push(loading)
      commitMainRender(children)
      return
    }

    if (summary.entries.length === 0) {
      const clean = document.createElement('div')
      clean.className = 'ws-empty-state'
      clean.textContent = summary.hiddenNoiseCount && !includeNoise ? 'Служебные файлы скрыты. Их можно показать в меню действий.'
        : summary.mode === 'git'
        ? 'Рабочее дерево чистое — изменений нет.'
        : 'Изменений за эту сессию пока нет.'
      children.push(clean)
      commitMainRender(children)
      return
    }

    const body = document.createElement('div')
    body.className = 'ws-changes-split'
    body.dataset.diffExpanded = String(diffExpanded)

    const diffPane = document.createElement('div')
    diffPane.className = 'ws-changes-diff-pane'
    const activeEntry = summary.entries.find(e => e.id === selectedEntryId)
    if (diffError) {
      const errEl = document.createElement('div')
      errEl.className = 'ws-inline-notice'
      errEl.dataset.kind = 'error'
      errEl.textContent = diffError
      diffPane.append(errEl)
    } else if (activeEntry && selectedDiff) {
      renderWorkspaceDiffViewer(diffPane, {
        folderPath: context.folderPath,
        entry: activeEntry,
        diff: selectedDiff,
        expanded: diffExpanded,
        split, onSplit: desktop ? value => { split = value; render() } : undefined,
        onToggleExpand: () => {
          diffExpanded = !diffExpanded
          render()
        },
        onOpenFile: opts.onOpenFile,
        onDiscardFile: window.api?.changes?.discard ? () => runChangeOp(() => reviewedDiscard(review(), activeEntry)) : undefined,
        onRevertHunk: window.api?.changes?.revertHunk ? hunkIndex => {
          const diff = selectedDiff
          if (!diff || diff.path !== activeEntry.path) return Promise.resolve()
          return runChangeOp(() => reviewedDiscard(review(), activeEntry, { diff, index: hunkIndex }))
        } : undefined
      })
    } else if (activeEntry) {
      const loadingDiff = document.createElement('div')
      loadingDiff.className = 'ws-empty-state'
      loadingDiff.textContent = 'Загрузка сравнения…'
      diffPane.append(loadingDiff)
    }
    body.append(diffPane)

    if (!diffExpanded) {
      const listScroll = document.createElement('div')
      listScroll.className = 'ws-changes-list zipply-scroll'
      if (summary.mode === 'git') {
        const staged = summary.entries.filter(e => e.scope === 'staged')
        const unstaged = summary.entries.filter(e => e.scope !== 'staged')
        if (staged.length > 0) listScroll.append(renderSection('Подготовлено', staged, 'git'))
        if (unstaged.length > 0) listScroll.append(renderSection(desktop ? 'Рабочая папка' : 'Изменения', unstaged, 'git'))
      } else {
        listScroll.append(renderSection(desktop ? 'Изменения за задачу' : 'Изменённые файлы', summary.entries, 'session'))
      }
      body.append(listScroll)
    }
    children.push(body)

    commitMainRender(children)
  }

  const unsubContext = subscribeWorkspaceContext(next => {
    if (opts.owner && next.sessionId !== opts.owner.sessionId) return
    const changed = next.sessionId !== context.sessionId || next.folderPath !== context.folderPath
    context = next
    if (!changed) return
    reviewLifetime.abort()
    reviewLifetime = new AbortController()
    isCommitting = changing = false
    commitMessage = ''
    diffSeq++
    selectedEntryId = null
    selectedDiff = null
    diffExpanded = false
    listError = diffError = ''
    summary = null
    includeNoise = false
    commitFeedback = ''
    render()
    syncWatch(context.folderPath)
    void refresh()
  })

  const unsubChanges = window.api?.changes?.onUpdated?.(payload => {
    if (!context.folderPath) return
    if (payload.folderPath.toLowerCase() === context.folderPath.toLowerCase()) {
      scheduleRefresh()
    }
  }) ?? (() => {})

  syncWatch(context.folderPath)
  void refresh()

  return {
    refresh,
    revealReply: replies?.reveal,
    isSaving: () => isCommitting || changing,
    destroy: () => {
      destroyed = true
      replies?.destroy()
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      reviewLifetime.abort()
      syncWatch(undefined)
      unsubContext()
      unsubChanges()
    }
  }
}
