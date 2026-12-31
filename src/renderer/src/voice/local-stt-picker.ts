import { controlIcon } from '../control-icon'
import { askDecision } from '../decision-dialog'
import { connectionFeedback } from '../services/connectionFeedback'
import { STT_MISSING_COMPONENT } from '../../../shared/wakeWord'
import {
  LOCAL_STT_MODEL_CATALOG,
  type LocalSttDownloadProgress,
  type LocalSttModelStatus
} from '../../../shared/localSttModels'

import { dictationLanguage, dictationOptions, rankedModels } from './dictation-options'

export interface LocalSttPickerController {
  refresh(selectedModelId?: string): Promise<LocalSttModelStatus[]>
  setSelectedModel(modelId: string): void
  getSelectedLabel(): string
  dispose(): void
}

export interface MountLocalSttPickerOptions {
  container: HTMLElement
  initialSelectedId?: string
  allowDelete?: boolean
  onSelectModel?: (modelId: string, installed: boolean) => void
  onModelDownloaded?: (modelId: string, models: LocalSttModelStatus[]) => void
  onModelDeleted?: (modelId: string, models: LocalSttModelStatus[]) => void
  onError?: (message: string) => void
}

interface RowRefs {
  row: HTMLDivElement
  infoBtn: HTMLButtonElement
  actions: HTMLDivElement
  progressBadge?: HTMLSpanElement
  activeBadge?: HTMLSpanElement
  selectBtn?: HTMLButtonElement
  deleteBtn?: HTMLButtonElement
  dlBtn?: HTMLButtonElement
  model: LocalSttModelStatus
}

function formatSizeMb(sizeMb: number): string {
  return sizeMb >= 1000 ? `${(sizeMb / 1024).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} ГБ` : `${sizeMb} МБ`
}

export function getShortModelLabel(modelId?: string): string {
  const normalized = (modelId || '').trim().toLowerCase()
  const match = LOCAL_STT_MODEL_CATALOG.find(
    (m) =>
      m.id === normalized ||
      m.runtimeId.toLowerCase() === normalized ||
      m.repoId.toLowerCase() === normalized
  )
  if (!match) return (modelId || '').trim() || LOCAL_STT_MODEL_CATALOG[0].label
  if (match.id === 'faster-whisper-large-v3-turbo') return 'Whisper Turbo'
  return match.label
}

function formatCompactMeta(model: LocalSttModelStatus): string {
  const shortDesc =
    model.id === 'gigaam-v4'
      ? 'Русский и английский'
      : model.id === 'gigaam-v3'
        ? 'Русский, пунктуация'
        : model.id === 'faster-whisper-large-v3-turbo'
          ? '42 языка и словарь'
          : model.id === 'parakeet-v3'
            ? '25 языков'
            : model.badge
  const latency = model.latencyLabel.replace('Меньше', 'меньше').replaceAll('.', ',')
  return `${shortDesc} · ${latency}`
}

export function mountLocalSttPicker(options: MountLocalSttPickerOptions): LocalSttPickerController {
  let selectedId = options.initialSelectedId?.trim() || LOCAL_STT_MODEL_CATALOG[0].id
  let models: LocalSttModelStatus[] = LOCAL_STT_MODEL_CATALOG.map((m) => ({
    ...m,
    installed: false,
    downloading: false
  }))
  const progressMap = new Map<string, LocalSttDownloadProgress>()
  const rowMap = new Map<string, RowRefs>()
  let activeDownloadId = ''
  let revision = 0
  let deletingId = ''
  let moreExpanded = false
  let disposed = false
  const allowDelete = options.allowDelete !== false

  const root = document.createElement('div')
  root.className = 'settings-card voice-mini-models-list'
  const heading = document.createElement('h4')
  heading.className = 'settings-card-title'
  heading.textContent = 'Модели распознавания'

  const primaryWrap = document.createElement('div')
  primaryWrap.className = 'voice-mini-models-group'

  const moreToggle = document.createElement('button')
  moreToggle.type = 'button'
  moreToggle.className = 'voice-mini-more-btn'
  moreToggle.setAttribute('aria-expanded', 'false')

  const extraCollapse = document.createElement('div')
  extraCollapse.className = 'voice-mini-models-collapse'
  extraCollapse.inert = true

  const extraCollapseInner = document.createElement('div')
  extraCollapseInner.className = 'voice-mini-models-collapse-inner'

  const extraWrap = document.createElement('div')
  extraWrap.className = 'voice-mini-models-extra'
  extraCollapseInner.append(extraWrap)
  extraCollapse.append(extraCollapseInner)

  moreToggle.addEventListener('click', () => {
    moreExpanded = !moreExpanded
    syncMoreToggle()
  })

  const controls = dictationOptions(language => {
    const installed = rankedModels(models, language).find(m => m.installed)
    if (installed) {
      selectedId = installed.id
      options.onSelectModel?.(selectedId, true)
    }
    moreExpanded = false
    syncAllRows()
  })
  const preferences = document.createElement('div')
  preferences.className = 'settings-card'
  const title = document.createElement('h4')
  title.className = 'settings-card-title'
  title.textContent = 'Голосовой ввод'
  preferences.append(title, controls.languages, controls.polish)
  root.append(heading, primaryWrap, moreToggle, extraCollapse)
  options.container.replaceChildren(preferences, root)

  const isSelected = (entry: LocalSttModelStatus): boolean => {
    const sel = selectedId.toLowerCase()
    return (
      sel === entry.id.toLowerCase() ||
      sel === entry.runtimeId.toLowerCase() ||
      sel === entry.repoId.toLowerCase()
    )
  }

  const syncMoreToggle = (): void => {
    const extraCount = rankedModels(models, dictationLanguage()).filter((m) => m.tier !== 'primary').length
    moreToggle.hidden = extraCount === 0
    moreToggle.setAttribute('aria-expanded', String(moreExpanded))
    moreToggle.textContent = moreExpanded
      ? 'Скрыть дополнительные модели'
      : `Ещё ${extraCount} ${extraCount === 1 ? 'модель' : extraCount < 5 ? 'модели' : 'моделей'}`
    extraCollapse.dataset.expanded = moreExpanded ? 'true' : 'false'
    extraCollapse.inert = !moreExpanded
  }

  const createRow = (model: LocalSttModelStatus): RowRefs => {
    const row = document.createElement('div')
    row.className = 'voice-mini-model'
    row.dataset.modelId = model.id

    const infoBtn = document.createElement('button')
    infoBtn.type = 'button'
    infoBtn.className = 'voice-mini-model-main'

    const titleLine = document.createElement('div')
    titleLine.className = 'voice-mini-model-top'

    const title = document.createElement('span')
    title.className = 'voice-mini-model-name'
    title.textContent = getShortModelLabel(model.id)
    title.title = model.label
    titleLine.append(title)

    if (model.recommended) {
      const tag = document.createElement('span')
      tag.className = 'voice-mini-tag'
      tag.textContent = 'Рекомендуется'
      titleLine.append(tag)
    }

    const meta = document.createElement('span')
    meta.className = 'voice-mini-model-meta'
    meta.textContent = formatCompactMeta(model)

    infoBtn.append(titleLine, meta)

    const actions = document.createElement('div')
    actions.className = 'voice-mini-model-actions'

    const refs: RowRefs = { row, infoBtn, actions, model }

    infoBtn.addEventListener('click', () => {
      if (!refs.model.installed) return
      selectedId = refs.model.id
      syncAllRows()
      options.onSelectModel?.(refs.model.id, true)
    })

    const size = document.createElement('span')
    size.className = 'voice-model-size'
    size.textContent = formatSizeMb(model.sizeMb)
    row.append(infoBtn, size, actions)
    return refs
  }

  const syncRow = (refs: RowRefs, model: LocalSttModelStatus): void => {
    refs.model = model
    const chosen = isSelected(model)
    const active = chosen && model.installed
    if (active) refs.row.dataset.selected = 'true'
    else delete refs.row.dataset.selected
    refs.infoBtn.setAttribute('aria-pressed', String(active))
    refs.infoBtn.disabled = !model.installed || Boolean(activeDownloadId || deletingId)

    const prog = progressMap.get(model.id)
    const isDownloading = model.downloading || activeDownloadId === model.id ||
      (!model.installed && prog?.status === 'downloading')

    if (isDownloading) {
      if (!refs.progressBadge) {
        const badge = document.createElement('span')
        badge.className = 'voice-mini-progress'
        badge.role = 'status'
        refs.progressBadge = badge
      }
      const pct = Math.max(0, Math.min(100, Math.round(prog?.percent ?? 0)))
      refs.progressBadge.textContent = pct > 0 ? `${pct}%` : '…'
      refs.progressBadge.title = prog && prog.downloadedMb > 0
        ? `${prog.downloadedMb} МБ из ${formatSizeMb(model.sizeMb)}` : 'Загрузка…'
      refs.progressBadge.setAttribute('aria-label', `Загрузка ${model.label}, ${pct}%`)
      refs.progressBadge.style.setProperty('--download', pct + '%')
      if (refs.actions.firstElementChild !== refs.progressBadge || refs.actions.childElementCount !== 1) {
        refs.actions.replaceChildren(refs.progressBadge)
      }
      return
    }

    if (model.installed) {
      const actionNodes: HTMLElement[] = []
      if (active) {
        if (!refs.activeBadge) {
          const badge = document.createElement('span')
          badge.className = 'voice-mini-active'
          badge.title = 'Выбрана'
          badge.append(controlIcon('complete'))
          refs.activeBadge = badge
        }
        actionNodes.push(refs.activeBadge)
      } else {
        if (!refs.selectBtn) {
          const selectBtn = document.createElement('button')
          selectBtn.type = 'button'
          selectBtn.className = 'voice-mini-btn'
          selectBtn.textContent = 'Выбрать'
          selectBtn.addEventListener('click', (ev) => {
            ev.stopPropagation()
            selectedId = refs.model.id
            syncAllRows()
            options.onSelectModel?.(refs.model.id, true)
          })
          refs.selectBtn = selectBtn
        }
        refs.selectBtn.disabled = Boolean(activeDownloadId || deletingId)
        actionNodes.push(refs.selectBtn)
      }

      if (allowDelete && typeof window !== 'undefined' && window.api?.voice?.deleteSttModel) {
        if (!refs.deleteBtn) {
          const delBtn = document.createElement('button')
          delBtn.type = 'button'
          delBtn.className = 'voice-mini-btn voice-mini-delete-btn'
          delBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation()
            if (deletingId || activeDownloadId || !refs.model.installed) return
            const target = refs.model
            if (!await askDecision({
              title: `Удалить ${target.label}?`,
              detail: `На диске освободится около ${formatSizeMb(target.sizeMb)}. Чтобы использовать эту модель для диктовки, её придётся скачать снова.`,
              confirm: 'Удалить', danger: true
            })) return
            if (disposed || !refs.row.isConnected || deletingId || activeDownloadId || !refs.model.installed ||
                target.id !== refs.model.id) return
            await triggerDelete(target)
          })
          refs.deleteBtn = delBtn
        }
        const isDeleting = deletingId === model.id
        refs.deleteBtn.disabled = Boolean(activeDownloadId || deletingId)
        refs.deleteBtn.title = `Удалить ${model.label}`
        refs.deleteBtn.setAttribute('aria-label', refs.deleteBtn.title)
        if (isDeleting) {
          refs.deleteBtn.replaceChildren(controlIcon('more'))
        } else {
          refs.deleteBtn.innerHTML = '<span class="ui-icon pack-icon icon-delete" aria-hidden="true"></span>'
        }
        actionNodes.push(refs.deleteBtn)
      }

      const matches =
        refs.actions.childElementCount === actionNodes.length &&
        actionNodes.every((node, i) => refs.actions.children[i] === node)
      if (!matches) {
        refs.actions.replaceChildren(...actionNodes)
      }
      return
    }

    if (!refs.dlBtn) {
      const dlBtn = document.createElement('button')
      dlBtn.type = 'button'
      dlBtn.className = 'voice-mini-btn voice-mini-download-btn'
      dlBtn.setAttribute('aria-label', `Скачать ${model.label}, ${formatSizeMb(model.sizeMb)}`)
      dlBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation()
        await triggerDownload(refs.model)
      })
      refs.dlBtn = dlBtn
    }
    refs.dlBtn.title = `Скачать ${model.label} (${formatSizeMb(model.sizeMb)})`
    refs.dlBtn.disabled = Boolean(activeDownloadId || deletingId || !window.api?.voice?.downloadSttModel)
    if (!window.api?.voice?.downloadSttModel) refs.dlBtn.title = 'Загрузка доступна в приложении Zipply.'
    if (refs.actions.firstElementChild !== refs.dlBtn || refs.actions.childElementCount !== 1) {
      refs.actions.replaceChildren(refs.dlBtn)
    }
  }

  const syncAllRows = (): void => {
    if (disposed) return

    const primaryNodes: HTMLElement[] = []
    const extraNodes: HTMLElement[] = []
    const seenIds = new Set<string>()

    controls.sync()
    controls.lock(Boolean(activeDownloadId || deletingId))
    for (const model of rankedModels(models, dictationLanguage())) {
      seenIds.add(model.id)
      let refs = rowMap.get(model.id)
      if (!refs || refs.model.recommended !== model.recommended) {
        refs = createRow(model)
        rowMap.set(model.id, refs)
      }
      syncRow(refs, model)
      if (model.tier === 'primary') primaryNodes.push(refs.row)
      else extraNodes.push(refs.row)
    }

    for (const [id, refs] of rowMap) {
      if (!seenIds.has(id)) {
        refs.row.remove()
        rowMap.delete(id)
      }
    }

    const syncOrder = (container: HTMLElement, desired: HTMLElement[]): void => {
      const matches =
        container.childElementCount === desired.length &&
        desired.every((node, idx) => container.children[idx] === node)
      if (!matches) container.replaceChildren(...desired)
    }

    syncOrder(primaryWrap, primaryNodes)
    syncOrder(extraWrap, extraNodes)
    syncMoreToggle()
  }

  const triggerDownload = async (model: LocalSttModelStatus): Promise<void> => {
    if (activeDownloadId || deletingId || model.downloading || model.installed) return
    revision++
    const api = typeof window !== 'undefined' ? window.api?.voice : undefined
    if (!api?.downloadSttModel) {
      options.onError?.('Скачивание локальных моделей доступно только в приложении Zipply.')
      return
    }
    activeDownloadId = model.id
    progressMap.set(model.id, {
      modelId: model.id,
      repoId: model.repoId,
      status: 'downloading',
      percent: 0,
      downloadedMb: 0,
      totalMb: model.sizeMb
    })
    syncAllRows()

    try {
      const updated = await api.downloadSttModel(model.id)
      if (disposed) return
      if (!updated.some(entry => entry.id === model.id && entry.installed)) throw new Error('incomplete')
      revision++
      models = updated
      selectedId = model.id
      activeDownloadId = ''
      progressMap.delete(model.id)
      syncAllRows()
      options.onModelDownloaded?.(model.id, updated)
    } catch (err) {
      if (disposed) return
      activeDownloadId = ''
      progressMap.delete(model.id)
      syncAllRows()
      options.onError?.((err instanceof Error && err.message.includes(STT_MISSING_COMPONENT)
          ? STT_MISSING_COMPONENT : connectionFeedback(err, 'Не удалось скачать модель. Проверьте подключение и свободное место на диске.')))
    }
  }

  const triggerDelete = async (model: LocalSttModelStatus): Promise<void> => {
    const api = typeof window !== 'undefined' ? window.api?.voice : undefined
    if (!api?.deleteSttModel) return
    revision++
    deletingId = model.id
    syncAllRows()
    try {
      const updated = await api.deleteSttModel(model.id)
      if (disposed) return
      revision++
      models = updated
      deletingId = ''
      syncAllRows()
      options.onModelDeleted?.(model.id, updated)
    } catch (err) {
      if (disposed) return
      deletingId = ''
      syncAllRows()
      options.onError?.(connectionFeedback(err, 'Не удалось удалить локальную модель. Повторите попытку.'))
    }
  }

  const unsubscribe =
    typeof window !== 'undefined' && window.api?.voice?.onSttDownloadProgress
      ? window.api.voice.onSttDownloadProgress((progress) => {
          if (disposed) return
          progressMap.set(progress.modelId, progress)
          if (progress.status !== 'downloading') progressMap.delete(progress.modelId)
          const refs = rowMap.get(progress.modelId)
          if (refs) {
            syncRow(refs, refs.model)
          } else {
            syncAllRows()
          }
        })
      : undefined

  syncAllRows()

  return {
    async refresh(nextSelected?: string): Promise<LocalSttModelStatus[]> {
      const current = ++revision
      if (nextSelected?.trim()) selectedId = nextSelected.trim()
      const listFn = typeof window !== 'undefined' ? window.api?.voice?.listSttModels : undefined
      if (listFn) {
        try {
          const res = await listFn()
          if (current === revision && !disposed && Array.isArray(res) && res.length > 0) {
            models = res
            for (const model of res) {
              if (model.installed && !model.downloading) progressMap.delete(model.id)
            }
          }
        } catch {
          /* keep fallback catalog */
        }
      }
      syncAllRows()
      return models
    },
    setSelectedModel(modelId: string): void {
      if (modelId.trim()) selectedId = modelId.trim()
      syncAllRows()
    },
    getSelectedLabel(): string {
      return getShortModelLabel(selectedId)
    },
    dispose(): void {
      revision++
      disposed = true
      unsubscribe?.()
      rowMap.clear()
      options.container.replaceChildren()
    }
  }
}
