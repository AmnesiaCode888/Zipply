import type { ChangeStatus, WorkspaceChangeEntry, WorkspaceChangesSummary, WorkspaceFileDiff } from '../../shared/workspaceChanges'
import { getActiveWorkspaceContext, subscribeWorkspaceContext } from './services/workspaceContext'
import { renderPathBadgeIcon, renderWorkspaceDiffViewer, type MountedViewHandle } from './workspace-diff-view'

export interface WorkspaceChangesViewOptions {
  onOpenFile?: (filePath: string) => void
  onCountChange?: (count: number) => void
}

export interface WorkspaceChangesViewHandle extends MountedViewHandle {
  refresh: () => Promise<void>
}

const STATUS_BADGE: Record<ChangeStatus, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'U',
  conflicted: '!'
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
  let context = getActiveWorkspaceContext()
  let includeNoise = false
  let summary: WorkspaceChangesSummary | null = null
  let selectedEntryId: string | null = null
  let selectedDiff: WorkspaceFileDiff | null = null
  let diffExpanded = false
  let diffError = ''
  let listError = ''
  let commitMessage = ''
  let commitFeedback = ''
  let commitFeedbackError = false
  let watchedFolder: string | undefined
  let summarySeq = 0
  let diffSeq = 0
  let refreshTimer: number | undefined
  let armDiscardAll = false
  let armDiscardTimer: number | undefined
  let isCommitting = false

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

  const syncCommitUi = (): void => {
    const canShowCommitBar = Boolean(context.folderPath && summary?.mode === 'git' && summary.entries.length > 0)
    const stagedCount = summary?.entries.filter(e => e.scope === 'staged').length ?? 0
    commitBar.hidden = !canShowCommitBar
    if (commitInput.value !== commitMessage) {
      commitInput.value = commitMessage
    }
    commitInput.disabled = isCommitting
    commitSubmitBtn.disabled = !canShowCommitBar || isCommitting || !commitMessage.trim()
    commitSubmitBtn.title = stagedCount > 0
      ? `Закоммитить подготовленные (${stagedCount})`
      : 'Подготовить все изменения и закоммитить'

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

  commitBar.addEventListener('submit', event => {
    event.preventDefault()
    const folderPath = context.folderPath
    const entries = summary?.entries ?? []
    const trimmed = commitMessage.trim()
    if (!folderPath || !trimmed || entries.length === 0 || isCommitting || !window.api?.changes) return

    const stagedCount = entries.filter(e => e.scope === 'staged').length
    isCommitting = true
    commitFeedback = ''
    commitFeedbackError = false
    syncCommitUi()

    void (async () => {
      try {
        if (stagedCount === 0) {
          const uniquePaths = [...new Set(entries.map(e => e.path))]
          const stageRes = await window.api.changes!.stage(folderPath, uniquePaths)
          if (destroyed) return
          if (stageRes?.error) {
            commitFeedback = stageRes.error
            commitFeedbackError = true
            isCommitting = false
            syncCommitUi()
            return
          }
        }
        const res = await window.api.changes!.commit(folderPath, trimmed)
        if (destroyed) return
        if (res.error) {
          commitFeedback = res.error
          commitFeedbackError = true
          isCommitting = false
          syncCommitUi()
          return
        }
        commitMessage = ''
        commitFeedback = res.data?.sha ? `Коммит ${res.data.sha} создан` : 'Коммит создан'
        commitFeedbackError = false
        isCommitting = false
        await refresh()
      } catch (err) {
        if (destroyed) return
        commitFeedback = err instanceof Error ? err.message : 'Не удалось выполнить коммит.'
        commitFeedbackError = true
        isCommitting = false
        syncCommitUi()
      }
    })()
  })

  commitBar.append(commitInput, commitSubmitBtn)
  footerSlot.append(commitBar, commitNotice)
  root.append(mainSlot, footerSlot)
  container.replaceChildren(root)

  const syncWatch = (folderPath?: string): void => {
    const clean = folderPath?.trim() || undefined
    if (watchedFolder === clean) return
    if (watchedFolder) {
      window.api?.changes?.unwatch(watchedFolder)
    }
    watchedFolder = clean
    if (watchedFolder) {
      window.api?.changes?.watch(watchedFolder)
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
        diffError = res.error || 'Не удалось загрузить diff.'
      } else {
        selectedDiff = res.data
      }
      render()
    } catch (err) {
      if (destroyed || req !== diffSeq) return
      selectedDiff = null
      diffError = err instanceof Error ? err.message : 'Ошибка загрузки diff.'
      render()
    }
  }

  const refresh = async (): Promise<void> => {
    const folderPath = context.folderPath
    const req = ++summarySeq
    if (!folderPath || !window.api?.changes) {
      summary = null
      selectedEntryId = null
      selectedDiff = null
      listError = ''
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
        selectedEntryId = currentSelected.id
        render()
        await loadDiffForEntry(currentSelected)
      } else {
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
    try {
      const res = await fn()
      if (destroyed) return
      if (res?.error) {
        listError = res.error
        render()
        return
      }
      await refresh()
    } catch (err) {
      if (!destroyed) {
        listError = err instanceof Error ? err.message : 'Операция не выполнена.'
        render()
      }
    }
  }

  const renderEntryRow = (entry: WorkspaceChangeEntry, mode: 'git' | 'session'): HTMLLIElement => {
    const li = document.createElement('li')
    li.className = 'ws-change-item'

    const selectBtn = document.createElement('button')
    selectBtn.type = 'button'
    selectBtn.className = 'ws-change-row'
    selectBtn.dataset.active = String(entry.id === selectedEntryId)

    const status = document.createElement('span')
    status.className = `ws-status-badge ws-status-${entry.status}`
    status.textContent = STATUS_BADGE[entry.status]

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
    selectBtn.title = entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path
    selectBtn.addEventListener('click', () => {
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
        unstageBtn.textContent = '−'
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
        stageBtn.textContent = '+'
        stageBtn.title = 'Подготовить к коммиту (Stage)'
        stageBtn.ariaLabel = `Подготовить ${entry.path}`
        stageBtn.addEventListener('click', () => {
          void runChangeOp(() => window.api.changes!.stage(context.folderPath!, [entry.path]))
        })
        actions.append(stageBtn)
      }
    }

    let rowArmed = false
    let rowArmTimer: number | undefined
    const discardBtn = document.createElement('button')
    discardBtn.type = 'button'
    discardBtn.className = 'ws-mini-btn ws-mini-danger'
    discardBtn.textContent = '↩'
    discardBtn.title = 'Откатить изменения'
    discardBtn.ariaLabel = `Откатить ${entry.path}`
    discardBtn.addEventListener('click', () => {
      if (!rowArmed) {
        rowArmed = true
        discardBtn.textContent = '✓?'
        discardBtn.dataset.armed = 'true'
        rowArmTimer = window.setTimeout(() => {
          rowArmed = false
          discardBtn.textContent = '↩'
          delete discardBtn.dataset.armed
        }, 2400)
        return
      }
      if (rowArmTimer !== undefined) window.clearTimeout(rowArmTimer)
      void runChangeOp(() => window.api.changes!.discard(context.sessionId, context.folderPath!, entry.path, entry.scope, entry.status))
    })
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
    } else if (mode === 'git' && title === 'Изменения' && entries.length > 0) {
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
    const prevList = mainSlot.querySelector<HTMLElement>('.ws-changes-list')
    const prevListScroll = prevList?.scrollTop ?? 0
    const prevDiffScrollEl = mainSlot.querySelector<HTMLElement>('.ws-diff-scroll, .ws-diff-hunks, .ws-changes-diff-pane')
    const prevDiffScroll = prevDiffScrollEl?.scrollTop ?? 0

    mainSlot.replaceChildren(...children)

    const nextList = mainSlot.querySelector<HTMLElement>('.ws-changes-list')
    if (nextList && prevListScroll > 0) nextList.scrollTop = prevListScroll
    const nextDiffScrollEl = mainSlot.querySelector<HTMLElement>('.ws-diff-scroll, .ws-diff-hunks, .ws-changes-diff-pane')
    if (nextDiffScrollEl && prevDiffScroll > 0) nextDiffScrollEl.scrollTop = prevDiffScroll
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
        modePill.append(branchIcon, branchText)
      } else {
        modePill.textContent = 'Сессия'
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

    if (summary && (summary.hiddenNoiseCount ?? 0) > 0) {
      const noiseBtn = document.createElement('button')
      noiseBtn.type = 'button'
      noiseBtn.className = 'ws-btn ws-btn-ghost'
      noiseBtn.ariaPressed = String(includeNoise)
      noiseBtn.textContent = includeNoise ? 'Скрыть служебные' : `+${summary.hiddenNoiseCount} скрыто`
      noiseBtn.addEventListener('click', () => {
        includeNoise = !includeNoise
        void refresh()
      })
      controls.append(noiseBtn)
    }

    if (summary && summary.mode === 'session' && summary.gitInstalled && !summary.hasGitFolder) {
      const gitBtn = document.createElement('button')
      gitBtn.type = 'button'
      gitBtn.className = 'ws-btn ws-btn-ghost'
      gitBtn.textContent = 'Git init'
      gitBtn.title = 'Инициализировать Git-репозиторий'
      gitBtn.addEventListener('click', () => {
        void runChangeOp(() => window.api.changes!.initRepo(context.folderPath!))
      })
      controls.append(gitBtn)
    }

    if (summary && summary.entries.length > 0 && window.api?.changes?.discardAll) {
      const discardAllBtn = document.createElement('button')
      discardAllBtn.type = 'button'
      discardAllBtn.className = 'ws-btn ws-btn-danger-ghost'
      discardAllBtn.textContent = armDiscardAll ? 'Откатить всё?' : 'Откатить всё'
      if (armDiscardAll) discardAllBtn.dataset.armed = 'true'
      discardAllBtn.addEventListener('click', () => {
        if (!armDiscardAll) {
          armDiscardAll = true
          render()
          if (armDiscardTimer !== undefined) window.clearTimeout(armDiscardTimer)
          armDiscardTimer = window.setTimeout(() => {
            armDiscardAll = false
            if (!destroyed) render()
          }, 2500)
          return
        }
        armDiscardAll = false
        if (armDiscardTimer !== undefined) window.clearTimeout(armDiscardTimer)
        void runChangeOp(() => window.api.changes!.discardAll!(context.sessionId, context.folderPath!, false))
      })
      controls.append(discardAllBtn)
    }

    const refreshBtn = document.createElement('button')
    refreshBtn.type = 'button'
    refreshBtn.className = 'ws-icon-btn'
    refreshBtn.title = 'Обновить изменения'
    refreshBtn.ariaLabel = 'Обновить изменения'
    refreshBtn.textContent = '↻'
    refreshBtn.addEventListener('click', () => void refresh())
    controls.append(refreshBtn)

    bar.append(info, controls)

    const children: HTMLElement[] = [bar]
    if (listError) {
      const errEl = document.createElement('div')
      errEl.className = 'ws-inline-notice'
      errEl.dataset.kind = 'error'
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
      clean.textContent = summary.mode === 'git'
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
        onToggleExpand: () => {
          diffExpanded = !diffExpanded
          render()
        },
        onOpenFile: opts.onOpenFile,
        onDiscardFile: async () => {
          await runChangeOp(() => window.api.changes!.discard(
            context.sessionId,
            context.folderPath!,
            activeEntry.path,
            activeEntry.scope,
            activeEntry.status
          ))
        },
        onRevertHunk: async hunkIndex => {
          await runChangeOp(() => window.api.changes!.revertHunk(
            context.sessionId,
            context.folderPath!,
            activeEntry.path,
            activeEntry.scope,
            hunkIndex
          ))
        }
      })
    } else if (activeEntry) {
      const loadingDiff = document.createElement('div')
      loadingDiff.className = 'ws-empty-state'
      loadingDiff.textContent = 'Загрузка diff…'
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
        if (unstaged.length > 0) listScroll.append(renderSection('Изменения', unstaged, 'git'))
      } else {
        listScroll.append(renderSection('Изменённые файлы', summary.entries, 'session'))
      }
      body.append(listScroll)
    }
    children.push(body)

    commitMainRender(children)
  }

  const unsubContext = subscribeWorkspaceContext(next => {
    const changed = next.sessionId !== context.sessionId || next.folderPath !== context.folderPath
    context = next
    if (!changed) return
    diffSeq++
    selectedEntryId = null
    selectedDiff = null
    diffExpanded = false
    commitFeedback = ''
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
    destroy: () => {
      destroyed = true
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      if (armDiscardTimer !== undefined) window.clearTimeout(armDiscardTimer)
      syncWatch(undefined)
      unsubContext()
      unsubChanges()
    }
  }
}
