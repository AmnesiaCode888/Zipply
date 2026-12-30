import { renderReleaseNotes } from './release-notes'
import { runUpdateAction } from './update-actions'

function isValidHttpsUrl(raw: string | undefined): boolean {
  if (!raw) return false
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password
  } catch {
    return false
  }
}

function initUpdateBanner(): void {
  const banner = document.getElementById('update-banner')
  const actionBtn = document.getElementById('update-banner-action') as HTMLButtonElement | null
  const downloadBtn = document.getElementById('update-banner-download') as HTMLButtonElement | null
  const titleEl = document.getElementById('update-banner-title')
  const subtitleEl = document.getElementById('update-banner-subtitle')
  const dismissBtn = document.getElementById('update-banner-dismiss') as HTMLButtonElement | null
  const dialog = document.getElementById('update-dialog') as HTMLDialogElement | null
  const dialogTitle = document.getElementById('update-dialog-title')
  const dialogNotes = document.getElementById('update-dialog-notes')
  const dialogManual = document.getElementById('update-dialog-manual') as HTMLAnchorElement | null
  const dialogImages = document.getElementById('update-dialog-images')
  const dialogClose = document.getElementById('update-dialog-close') as HTMLButtonElement | null
  const dialogLater = document.getElementById('update-dialog-later') as HTMLButtonElement | null
  const dialogInstall = document.getElementById('update-dialog-install') as HTMLButtonElement | null
  const updates = window.api?.updates
  if (!banner || !actionBtn || !titleEl || !updates) return

  // The title follows the chat column during panel resizing. Only share its
  // row when the whole notice fits between the navigation and the title.
  const header = banner.closest<HTMLElement>('.window-header')
  const pill = document.getElementById('chat-status-pill')
  const sections = document.querySelector<HTMLElement>('.sidebar-sections')
  const frame = header?.querySelector<HTMLElement>('.workspace-frame')
  if (header && pill && sections && frame) {
    const fitBanner = (): void => {
      if (banner.hidden || !banner.offsetWidth) return
      const start = header.getBoundingClientRect().left + parseFloat(getComputedStyle(header).paddingLeft)
      const left = Math.max(start, sections.getBoundingClientRect().right + 10)
      const inline = left + banner.getBoundingClientRect().width + 10 <= pill.getBoundingClientRect().left
      banner.toggleAttribute('data-inline', inline)
      banner.style.setProperty('--update-offset', (left - start) + 'px')
    }
    const observer = new ResizeObserver(fitBanner)
    for (const element of [header, sections, frame, pill, banner]) observer.observe(element)
  }

  let activeVersion: string | null = null
  let dismissedVersion: string | null = null
  let hasDetails = false
  let currentStatus = 'idle'
  let external = false
  let hasDirectDownload = false
  let isMandatory = false

  const applyState = (state: {
    status: string
    latestVersion?: string | null
    releaseUrl?: string
    downloadUrl?: string | null
    releaseNotes?: string | null
    releaseImages?: string[]
    progressPercent?: number | null
    checkError?: string | null
    mandatory?: boolean
    installMode?: 'restart' | 'external'
    error?: string | null
  }): void => {
    const version = state.latestVersion?.trim() || null
    currentStatus = state.status
    subtitleEl?.removeAttribute('role')
    external = state.installMode === 'external'
    hasDirectDownload = Boolean(state.downloadUrl)
    isMandatory = state.mandatory === true
    const visibleStatuses = ['available', 'downloading', 'paused', 'ready', 'installing']
    const retry = state.status === 'error' && hasDirectDownload && Boolean(version)
    if (downloadBtn) {
      const pause = state.status === 'downloading' && Boolean(updates.pause)
      downloadBtn.hidden = !hasDirectDownload || (!['available', 'paused'].includes(state.status) && !retry && !pause)
      downloadBtn.textContent = pause ? 'Пауза' : state.status === 'paused' ? 'Продолжить' : retry ? 'Повторить' : 'Скачать'
    }
    const canShow =
      (visibleStatuses.includes(state.status) || retry) &&
      (hasDirectDownload || isValidHttpsUrl(state.releaseUrl) || state.status === 'ready') &&
      (!version || isMandatory || dismissedVersion !== version)

    if (!canShow) {
      banner.hidden = true
      if (dialog?.open) dialog.close()
      return
    }

    activeVersion = version
    banner.dataset.status = state.status
    if (dismissBtn) dismissBtn.hidden = isMandatory

    if (retry) {
      titleEl.textContent = 'Ошибка загрузки'
      if (subtitleEl) subtitleEl.textContent = state.error || version || ''
    } else if (state.status === 'paused') {
      titleEl.textContent = 'Загрузка приостановлена'
      if (subtitleEl) subtitleEl.textContent = version ?? ''
    } else if (state.status === 'downloading') {
      const pct = typeof state.progressPercent === 'number' ? `${state.progressPercent}%` : '…'
      titleEl.textContent = version ? `Загрузка ${version}` : 'Загрузка обновления'
      if (subtitleEl) subtitleEl.textContent = `Скачивается (${pct})`
    } else if (state.status === 'ready') {
      titleEl.textContent = version ? `Готова версия ${version}` : 'Обновление готово'
      if (subtitleEl) subtitleEl.textContent = state.error || state.checkError || (
        state.installMode === 'external' ? 'Нажмите, чтобы открыть установщик' : 'Нажмите, чтобы установить и перезапустить'
      )
    } else if (state.status === 'installing') {
      titleEl.textContent = 'Установка обновления…'
      if (subtitleEl) subtitleEl.textContent = 'Приложение скоро перезапустится'
    } else {
      titleEl.textContent = version ? `Версия ${version}` : 'Обновление'
      if (subtitleEl) {
        subtitleEl.textContent = hasDirectDownload
          ? (state.releaseNotes || state.releaseImages?.length ? 'Что нового' : 'Доступно обновление')
          : 'Нажмите, чтобы открыть загрузку'
      }
    }

    const notes = state.releaseNotes?.trim() || ''
    const validImages = (state.releaseImages ?? []).filter((src) => isValidHttpsUrl(src))
    hasDetails = Boolean(notes || validImages.length > 0)
    actionBtn.disabled = state.status === 'installing' || (!hasDetails && state.status === 'downloading' && !updates.pause)
    actionBtn.title = [titleEl.textContent, subtitleEl?.textContent].filter(Boolean).join(' · ')

    if (dialogTitle) {
      dialogTitle.textContent =
        state.status === 'ready'
          ? version ? `Обновление ${version} готово` : 'Обновление готово'
          : version ? `Доступна версия ${version}` : 'Доступно обновление'
    }
    if (dialogInstall) {
      dialogInstall.disabled = state.status === 'installing' || (state.status === 'downloading' && !updates.pause)
      if (state.status === 'installing') dialogInstall.textContent = 'Установка…'
      else if (state.status === 'downloading') dialogInstall.textContent = updates.pause ? 'Пауза' : 'Загрузка…'
      else if (state.status === 'paused') dialogInstall.textContent = 'Продолжить загрузку'
      else if (state.status === 'ready') {
        dialogInstall.textContent = state.installMode === 'external' ? 'Открыть установщик' : 'Установить и перезапустить'
      } else dialogInstall.textContent = hasDirectDownload ? 'Скачать обновление' : 'Открыть загрузку'
    }
    if (dialogManual) {
      dialogManual.hidden = !hasDirectDownload || !isValidHttpsUrl(state.releaseUrl)
      if (!dialogManual.hidden) dialogManual.href = state.releaseUrl!
      else dialogManual.removeAttribute('href')
    }
    if (dialogNotes) {
      renderReleaseNotes(dialogNotes, notes)
      dialogNotes.hidden = !notes
    }
    if (dialogImages) {
      dialogImages.replaceChildren()
      for (const src of validImages) {
        const img = document.createElement('img')
        img.className = 'update-dialog-image'
        img.src = src
        img.alt = ''
        img.loading = 'lazy'
        img.decoding = 'async'
        dialogImages.append(img)
      }
      dialogImages.hidden = validImages.length === 0
    }

    banner.hidden = false
  }

  const triggerPrimaryAction = (): void => {
    void runUpdateAction(
      () => ({ status: currentStatus, version: activeVersion, direct: hasDirectDownload, external }),
      applyState, message => {
        if (subtitleEl) { subtitleEl.role = 'alert'; subtitleEl.textContent = message }
      }
    )
  }

  downloadBtn?.addEventListener('click', triggerPrimaryAction)
  actionBtn.addEventListener('click', () => {
    if (hasDetails && dialog && typeof dialog.showModal === 'function') {
      dialog.showModal()
      return
    }
    triggerPrimaryAction()
  })

  dismissBtn?.addEventListener('click', () => {
    if (isMandatory) return
    if (activeVersion) dismissedVersion = activeVersion
    banner.hidden = true
  })

  dialogClose?.addEventListener('click', () => dialog?.close())
  dialogLater?.addEventListener('click', () => dialog?.close())
  dialogInstall?.addEventListener('click', () => {
    dialog?.close()
    triggerPrimaryAction()
  })
  dialog?.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close()
  })

  void updates.getState?.().then(state => {
    if (currentStatus === 'idle' && !activeVersion) applyState(state)
  }).catch(() => {})
  updates.onStateChanged?.(applyState)
}

initUpdateBanner()
