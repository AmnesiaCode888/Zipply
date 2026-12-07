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
  const titleEl = document.getElementById('update-banner-title')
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

  const applyState = (state: {
    status: string
    latestVersion?: string | null
    releaseUrl?: string
    releaseNotes?: string | null
    releaseImages?: string[]
  }): void => {
    const version = state.latestVersion?.trim() || null
    const canShow =
      state.status === 'available' &&
      isValidHttpsUrl(state.releaseUrl) &&
      (!version || dismissedVersion !== version)

    if (!canShow) {
      banner.hidden = true
      if (dialog?.open) dialog.close()
      return
    }

    activeVersion = version
    titleEl.textContent = version ? `Версия ${version}` : 'Обновление'

    const notes = state.releaseNotes?.trim() || ''
    const validImages = (state.releaseImages ?? []).filter((src) => isValidHttpsUrl(src))
    hasDetails = Boolean(notes || validImages.length > 0)

    if (dialogTitle) {
      dialogTitle.textContent = version ? `Доступна версия ${version}` : 'Доступно обновление'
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

  actionBtn.addEventListener('click', () => {
    if (hasDetails && dialog && typeof dialog.showModal === 'function') {
      dialog.showModal()
      return
    }
    void updates.openDownload?.()
  })

  dismissBtn?.addEventListener('click', () => {
    if (activeVersion) dismissedVersion = activeVersion
    banner.hidden = true
  })

  dialogClose?.addEventListener('click', () => dialog?.close())
  dialogLater?.addEventListener('click', () => dialog?.close())
  dialogInstall?.addEventListener('click', () => {
    dialog?.close()
    void updates.openDownload?.()
  })
  dialog?.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close()
  })

  void updates.getState?.().then(applyState).catch(() => {})
  updates.onStateChanged?.(applyState)
}

initUpdateBanner()
