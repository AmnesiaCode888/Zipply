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
  const textEl = document.getElementById('update-banner-text')
  const dismissBtn = document.getElementById('update-banner-dismiss') as HTMLButtonElement | null
  const updates = window.api?.updates
  if (!banner || !actionBtn || !textEl || !updates) return

  let activeVersion: string | null = null
  let dismissedVersion: string | null = null

  const applyState = (state: {
    status: string
    latestVersion?: string | null
    releaseUrl?: string
  }): void => {
    const version = state.latestVersion?.trim() || null
    const canShow =
      state.status === 'available' &&
      isValidHttpsUrl(state.releaseUrl) &&
      (!version || dismissedVersion !== version)

    if (!canShow) {
      banner.hidden = true
      return
    }

    activeVersion = version
    textEl.textContent = version
      ? `Доступна новая версия ${version} — нажмите, чтобы установить`
      : 'Доступна новая версия — нажмите, чтобы установить'
    banner.hidden = false
  }

  actionBtn.addEventListener('click', () => {
    void updates.openDownload?.()
  })

  dismissBtn?.addEventListener('click', () => {
    if (activeVersion) dismissedVersion = activeVersion
    banner.hidden = true
  })

  void updates.getState?.().then(applyState).catch(() => {})
  updates.onStateChanged?.(applyState)
}

initUpdateBanner()
