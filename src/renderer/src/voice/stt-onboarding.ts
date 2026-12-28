import {
  LOCAL_STT_MODEL_CATALOG,
  type LocalSttModelCatalogEntry,
  type LocalSttModelStatus
} from '../../../shared/localSttModels'
import { dictationLanguage, dictationOptions, rankedModels } from './dictation-options'
import { saveVoiceModel } from '../services/settingsService'

export const STT_ONBOARDING_DONE_KEY = 'zipply:stt-onboarding-done'
export const RECOMMENDED_STT_MODEL_ID = 'gigaam-v4'

function formatSizeMb(sizeMb: number): string {
  return sizeMb >= 1000 ? `${(sizeMb / 1024).toFixed(1)} ГБ` : `${sizeMb} МБ`
}

function getRecommendedModelId(): string {
  const rec = LOCAL_STT_MODEL_CATALOG.find(m => m.recommended) ?? LOCAL_STT_MODEL_CATALOG[0]
  return rec?.id || RECOMMENDED_STT_MODEL_ID
}

function isAuthGateLocked(): boolean {
  return typeof document !== 'undefined' && document.body.hasAttribute('data-auth-gate')
}

export interface SttOnboardingHandle {
  destroy(): void
}

export function initSttOnboarding(force = false): SttOnboardingHandle {
  const voiceApi = typeof window !== 'undefined' ? window.api?.voice : undefined
  if (!voiceApi?.listSttModels || !voiceApi?.downloadSttModel) {
    return { destroy: () => {} }
  }
  if (window.api?.isE2e) {
    return { destroy: () => {} }
  }
  try {
    if (!force && localStorage.getItem(STT_ONBOARDING_DONE_KEY) === '1') {
      return { destroy: () => {} }
    }
  } catch {
    return { destroy: () => {} }
  }

  let disposed = false
  let checked = false
  let dialogEl: HTMLDialogElement | null = null

  const cleanup = (): void => {
    disposed = true
    window.removeEventListener('zipply:auth-gate-changed', onGateChange)
    dialogEl?.remove()
    dialogEl = null
  }

  const openModal = (models: readonly LocalSttModelStatus[]): void => {
    if (disposed || dialogEl || document.querySelector('#stt-onboarding-dialog')) return

    let selectedId = getRecommendedModelId()
    let showExtra = false
    let downloading = false
    let unsubProgress: (() => void) | undefined

    const dialog = document.createElement('dialog')
    dialog.id = 'stt-onboarding-dialog'
    dialog.className = 'stt-onboarding-dialog'
    dialog.setAttribute('aria-labelledby', 'stt-onboarding-title')

    const header = document.createElement('div')
    header.className = 'stt-onboarding-header'

    const title = document.createElement('h2')
    title.id = 'stt-onboarding-title'
    title.className = 'stt-onboarding-title'
    title.textContent = 'Модель распознавания речи'

    const desc = document.createElement('p')
    desc.className = 'stt-onboarding-desc'
    desc.textContent =
      'Выберите язык диктовки. После загрузки модели речь распознаётся на устройстве.'
    header.append(title, desc)

    const listWrap = document.createElement('div')
    listWrap.className = 'stt-onboarding-list zipply-scroll'
    listWrap.setAttribute('role', 'radiogroup')
    listWrap.setAttribute('aria-label', 'Выбор модели распознавания речи')

    const extraToggle = document.createElement('button')
    extraToggle.type = 'button'
    extraToggle.className = 'voice-mini-more-btn stt-onboarding-more'

    const progressWrap = document.createElement('div')
    progressWrap.id = 'stt-onboarding-progress'
    progressWrap.className = 'stt-onboarding-progress'
    progressWrap.hidden = true

    const progressHeader = document.createElement('div')
    progressHeader.className = 'stt-onboarding-progress-head'
    const progressLabel = document.createElement('span')
    progressLabel.textContent = 'Загрузка модели…'
    const progressValue = document.createElement('span')
    progressValue.textContent = '1%'
    progressHeader.append(progressLabel, progressValue)

    const progressTrack = document.createElement('div')
    progressTrack.className = 'settings-limit-track'
    const progressFill = document.createElement('div')
    progressFill.className = 'settings-limit-fill'
    progressFill.style.width = '1%'
    progressTrack.append(progressFill)
    progressWrap.append(progressHeader, progressTrack)

    const errorBox = document.createElement('p')
    errorBox.id = 'stt-onboarding-error'
    errorBox.className = 'stt-onboarding-error'
    errorBox.setAttribute('role', 'alert')
    errorBox.hidden = true

    const footer = document.createElement('div')
    footer.className = 'stt-onboarding-actions'

    const laterBtn = document.createElement('button')
    laterBtn.type = 'button'
    laterBtn.id = 'stt-onboarding-later'
    laterBtn.className = 'settings-action-btn'
    laterBtn.textContent = 'Позже'

    const confirmBtn = document.createElement('button')
    confirmBtn.type = 'button'
    confirmBtn.id = 'stt-onboarding-confirm'
    confirmBtn.className = 'settings-action-btn settings-action-primary'

    footer.append(laterBtn, confirmBtn)
    const controls = dictationOptions(() => {
      selectedId = available()[0]?.id ?? ''
      showExtra = false
      syncControls()
    })
    dialog.append(header, controls.languages, listWrap, extraToggle, controls.polish, progressWrap, errorBox, footer)

    const catalogList: readonly LocalSttModelCatalogEntry[] =
      models.length > 0 ? models : LOCAL_STT_MODEL_CATALOG

    const available = () => rankedModels(catalogList, dictationLanguage())
    selectedId = available()[0]?.id ?? selectedId
    const getSelectedEntry = (): LocalSttModelCatalogEntry =>
      catalogList.find(m => m.id === selectedId) ?? catalogList[0]

    const syncControls = (): void => {
      const selected = getSelectedEntry()
      controls.lock(downloading)
      const primary = available().filter(m => m.tier === 'primary')
      const extra = available().filter(m => m.tier !== 'primary')
      const visible = showExtra ? [...primary, ...extra] : primary

      extraToggle.hidden = extra.length === 0 || downloading
      extraToggle.textContent = showExtra ? 'Скрыть другие модели' : `Другие модели (${extra.length})`

      listWrap.replaceChildren(
        ...visible.map(entry => {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'stt-onboarding-option'
          btn.setAttribute('role', 'radio')
          btn.dataset.modelId = entry.id
          const checkedOpt = entry.id === selectedId
          btn.setAttribute('aria-checked', String(checkedOpt))
          btn.disabled = downloading

          const top = document.createElement('div')
          top.className = 'voice-mini-model-top'

          const name = document.createElement('span')
          name.className = 'voice-mini-model-name'
          name.textContent = entry.label
          top.append(name)

          if (entry.recommended) {
            const tag = document.createElement('span')
            tag.className = 'voice-mini-tag is-accent'
            tag.textContent = 'Рекомендуется'
            top.append(tag)
          }

          const meta = document.createElement('span')
          meta.className = 'voice-mini-model-meta'
          meta.textContent = `${/^\d+$/.test(entry.languagesLabel) ? entry.languagesLabel + ' языков' : entry.languagesLabel.replace('Russian', 'Русский')} · ${entry.latencyLabel} · ${formatSizeMb(entry.sizeMb)}`

          btn.append(top, meta)
          btn.addEventListener('click', () => {
            if (downloading) return
            selectedId = entry.id
            errorBox.hidden = true
            syncControls()
          })
          return btn
        })
      )

      if (!downloading) {
        confirmBtn.disabled = false
        confirmBtn.textContent = `Скачать · ${formatSizeMb(selected.sizeMb)}`
        laterBtn.textContent = 'Позже'
      } else {
        confirmBtn.disabled = true
        confirmBtn.textContent = 'Скачивание…'
        laterBtn.textContent = 'Продолжить в фоне'
      }
    }

    const closeModal = (markDone: boolean): void => {
      unsubProgress?.()
      unsubProgress = undefined
      if (markDone) {
        try {
          localStorage.setItem(STT_ONBOARDING_DONE_KEY, '1')
        } catch {
          /* ignore */
        }
      }
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close()
      }
      dialog.remove()
      if (dialogEl === dialog) dialogEl = null
    }

    extraToggle.addEventListener('click', () => {
      showExtra = !showExtra
      syncControls()
    })

    laterBtn.addEventListener('click', () => {
      closeModal(true)
    })

    confirmBtn.addEventListener('click', async () => {
      if (downloading) return
      const chosen = getSelectedEntry()
      downloading = true
      errorBox.hidden = true
      progressWrap.hidden = false
      progressLabel.textContent = `Скачивание ${chosen.label}…`
      progressValue.textContent = '1%'
      progressFill.style.width = '1%'
      syncControls()

      void saveVoiceModel(chosen.id).catch(() => {})

      unsubProgress?.()
      unsubProgress = voiceApi.onSttDownloadProgress?.(progress => {
        if (progress.modelId !== chosen.id) return
        const pct = Math.max(1, Math.min(100, progress.percent || 1))
        progressFill.style.width = `${pct}%`
        progressValue.textContent =
          progress.downloadedMb > 0 ? `${pct}% · ${progress.downloadedMb} МБ` : `${pct}%`
      })

      try {
        await voiceApi.downloadSttModel!(chosen.id)
        if (disposed) return
        window.dispatchEvent(new CustomEvent('zipply:stt-models-changed'))
        closeModal(true)
      } catch (err) {
        if (disposed) return
        downloading = false
        unsubProgress?.()
        unsubProgress = undefined
        progressWrap.hidden = true
        const msg = err instanceof Error ? err.message : 'Не удалось скачать модель'
        errorBox.textContent = msg.replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/i, '')
        errorBox.hidden = false
        syncControls()
        confirmBtn.textContent = 'Повторить'
      }
    })

    dialog.addEventListener('cancel', event => {
      event.preventDefault()
      closeModal(true)
    })

    syncControls()
    document.body.append(dialog)
    dialogEl = dialog
    if (typeof dialog.showModal === 'function') {
      dialog.showModal()
    } else {
      dialog.setAttribute('open', '')
    }
  }

  const maybeRun = async (): Promise<void> => {
    if (disposed || checked || isAuthGateLocked()) return
    checked = true
    try {
      const models = await voiceApi.listSttModels!()
      if (disposed || !Array.isArray(models) || models.length === 0) return
      if (!force && models.some(m => m.installed)) {
        try {
          localStorage.setItem(STT_ONBOARDING_DONE_KEY, '1')
        } catch {
          /* ignore */
        }
        return
      }
      if (!isAuthGateLocked()) {
        openModal(models)
      }
    } catch {
      /* ignore startup lookup failures */
    }
  }

  const onGateChange = (event: Event): void => {
    const locked = (event as CustomEvent<{ locked?: boolean }>).detail?.locked
    if (locked === false) {
      void maybeRun()
    }
  }

  if (force) {
    void maybeRun()
    return { destroy: cleanup }
  }
  window.addEventListener('zipply:auth-gate-changed', onGateChange)

  // If auth API isn't present or auth already resolved unlocked, check right after auth state settles.
  if (window.api?.auth?.getState) {
    void window.api.auth
      .getState()
      .then(state => {
        const unlocked =
          state.authMode === 'guest' || (state.authMode === 'zipply' && state.sessionStatus === 'authenticated')
        if (unlocked && !isAuthGateLocked()) {
          void maybeRun()
        }
      })
      .catch(() => {})
  } else {
    void maybeRun()
  }

  return { destroy: cleanup }
}
