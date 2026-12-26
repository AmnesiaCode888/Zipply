function isValidHttpsUrl(raw: string | undefined): boolean {
  if (!raw) return false
  try {
    return new URL(raw).protocol === 'https:'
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
  const dialogImages = document.getElementById('update-dialog-images')
  const dialogClose = document.getElementById('update-dialog-close') as HTMLButtonElement | null
  const dialogLater = document.getElementById('update-dialog-later') as HTMLButtonElement | null
  const dialogInstall = document.getElementById('update-dialog-install') as HTMLButtonElement | null
  const updates = window.api?.updates
  if (!banner || !actionBtn || !titleEl || !updates) return

  let activeVersion: string | null = null
  let dismissedVersion: string | null = null
  let hasDetails = false
  let currentStatus = 'idle'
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
    mandatory?: boolean
  }): void => {
    const version = state.latestVersion?.trim() || null
    currentStatus = state.status
    hasDirectDownload = Boolean(state.downloadUrl)
    isMandatory = state.mandatory === true
    const visibleStatuses = ['available', 'downloading', 'ready', 'installing']
    const retry = state.status === 'error' && hasDirectDownload && Boolean(version)
    if (downloadBtn) {
      downloadBtn.hidden = !hasDirectDownload || (state.status !== 'available' && !retry)
      downloadBtn.textContent = retry ? 'Повторить' : 'Скачать'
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
    if (dismissBtn) dismissBtn.hidden = isMandatory

    if (retry) {
      titleEl.textContent = 'Ошибка загрузки'
      if (subtitleEl) subtitleEl.textContent = version ?? ''
    } else if (state.status === 'downloading') {
      const pct = typeof state.progressPercent === 'number' ? `${state.progressPercent}%` : '…'
      titleEl.textContent = version ? `Загрузка ${version}` : 'Загрузка обновления'
      if (subtitleEl) subtitleEl.textContent = `Скачивается (${pct})`
    } else if (state.status === 'ready') {
      titleEl.textContent = version ? `Готова версия ${version}` : 'Обновление готово'
      if (subtitleEl) subtitleEl.textContent = 'Нажмите, чтобы установить и перезапустить'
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

    if (dialogTitle) {
      dialogTitle.textContent =
        state.status === 'ready'
          ? version ? `Обновление ${version} готово` : 'Обновление готово'
          : version ? `Доступна версия ${version}` : 'Доступно обновление'
    }
    if (dialogInstall) {
      dialogInstall.disabled = state.status === 'downloading' || state.status === 'installing'
      dialogInstall.textContent = dialogInstall.disabled
        ? (state.status === 'downloading' ? 'Загрузка…' : 'Установка…') :
        state.status === 'ready'
          ? 'Установить и перезапустить'
          : hasDirectDownload
            ? 'Скачать обновление'
            : 'Открыть загрузку'
    }
    if (dialogNotes) {
      dialogNotes.textContent = notes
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
    if (currentStatus === 'ready' && updates.installAndRestart) {
      void updates.installAndRestart()
      return
    }
    if ((currentStatus === 'available' || currentStatus === 'error') && hasDirectDownload && updates.download) {
      void updates.download()
      return
    }
    if (currentStatus === 'downloading' || currentStatus === 'installing') return
    void updates.openDownload?.()
  }

  downloadBtn?.addEventListener('click', triggerPrimaryAction)
  actionBtn.addEventListener('click', () => {
    if (currentStatus === 'ready') {
      triggerPrimaryAction()
      return
    }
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

  void updates.getState?.().then(applyState).catch(() => {})
  updates.onStateChanged?.(applyState)
}

initUpdateBanner()
