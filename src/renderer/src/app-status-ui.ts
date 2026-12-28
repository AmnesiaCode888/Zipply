import { formatEtaCountdown, statusWarning, type AppAnnouncement, type AppComponentStatus, type AppStatusSnapshot } from '../../shared/appStatus'

const DISMISSED_KEY = 'zipply_dismissed_announcements'

const MODE_TITLES: Record<AppStatusSnapshot['mode'], string> = {
  operational: 'Все сервисы работают',
  degraded: 'Возможны задержки',
  maintenance: 'Технические работы'
}

const COMP_LABELS: Record<AppComponentStatus, string> = {
  operational: 'Работает',
  degraded: 'Замедлен',
  maintenance: 'Тех. работы',
  outage: 'Сбой'
}

function loadDismissed(): Set<string> {
  try {
    const raw = window.api?.storage?.get(DISMISSED_KEY)?.value ?? localStorage.getItem(DISMISSED_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function saveDismissed(ids: Set<string>): void {
  const payload = JSON.stringify([...ids].slice(-50))
  try {
    window.api?.storage?.set(DISMISSED_KEY, payload)
  } catch {
    try { localStorage.setItem(DISMISSED_KEY, payload) } catch {}
  }
}

function initAppStatusUi(): void {
  const statusApi = window.api?.status
  if (!statusApi) return

  const bar = document.getElementById('app-status-bar')
  const trigger = document.getElementById('app-status-bar-trigger') as HTMLButtonElement | null
  const barDot = document.getElementById('app-status-bar-dot')
  const barCopy = document.getElementById('app-status-bar-copy')
  const barMeta = document.getElementById('app-status-bar-meta')
  const barCta = document.getElementById('app-status-bar-cta') as HTMLButtonElement | null
  const barDismiss = document.getElementById('app-status-bar-dismiss') as HTMLButtonElement | null

  const dialog = document.getElementById('app-status-dialog') as HTMLDialogElement | null
  const dialogDot = document.getElementById('app-status-dialog-dot')
  const dialogTitle = document.getElementById('app-status-dialog-title')
  const dialogDesc = document.getElementById('app-status-dialog-desc')
  const dialogList = document.getElementById('app-status-dialog-list')
  const dialogNotices = document.getElementById('app-status-dialog-notices')
  const dialogRefresh = document.getElementById('app-status-dialog-refresh') as HTMLButtonElement | null
  const dialogClose = document.getElementById('app-status-dialog-close') as HTMLButtonElement | null

  const overlay = document.querySelector<HTMLDialogElement>('#maintenance-overlay')
  overlay?.addEventListener('cancel', event => event.preventDefault())
  const overlayTitle = document.getElementById('maintenance-title')
  const overlayMessage = document.getElementById('maintenance-message')
  const overlayEta = document.getElementById('maintenance-eta')
  const overlayList = document.getElementById('maintenance-services')
  const overlayRetry = document.getElementById('maintenance-retry') as HTMLButtonElement | null
  const overlayBypass = document.getElementById('maintenance-bypass') as HTMLButtonElement | null

  if (!bar || !trigger || !barDot || !barCopy) return

  const dismissed = loadDismissed()
  let bypassedMaintenance = false
  let current: AppStatusSnapshot | null = null
  let activeAnnouncement: AppAnnouncement | null = null

  const renderComponents = (container: HTMLElement | null, state: AppStatusSnapshot): void => {
    if (!container) return
    container.replaceChildren()
    container.hidden = !state.reachable || state.services.length === 0
    if (container.hidden) return
    for (const svc of state.services) {
      const row = document.createElement('div')
      row.className = 'app-status-item'
      const main = document.createElement('div')
      main.className = 'app-status-item-main'
      const label = document.createElement('span')
      label.className = 'app-status-item-label'
      label.textContent = svc.label
      main.append(label)
      if (svc.note) {
        const note = document.createElement('span')
        note.className = 'app-status-item-note'
        note.textContent = svc.note
        main.append(note)
      }
      const right = document.createElement('span')
      right.className = 'app-status-item-state'
      const dot = document.createElement('span')
      dot.className = 'app-status-dot'
      dot.dataset.level = svc.status
      const text = document.createElement('span')
      text.textContent = COMP_LABELS[svc.status] ?? svc.status
      right.append(dot, text)
      row.append(main, right)
      container.append(row)
    }
  }

  const render = (state: AppStatusSnapshot): void => {
    current = state
    if (state.mode !== 'maintenance' || !state.blockRequests) {
      bypassedMaintenance = false
    }

    const warning = statusWarning(state)
    const eta = state.reachable ? formatEtaCountdown(state.etaAt) : ''
    const notices = state.reachable ? state.announcements : []
    const visibleAnnouncements = notices.filter((a) => !dismissed.has(a.id))
    activeAnnouncement = visibleAnnouncements[0] ?? null

    const isBlocking = state.mode === 'maintenance' && state.blockRequests && !bypassedMaintenance
    if (overlay) {
      if (isBlocking) {
        if (overlayTitle) overlayTitle.textContent = state.title || 'Идут технические работы'
        if (overlayMessage) {
          overlayMessage.textContent = state.message || 'Обновляем серверы Zipply. Ваши локальные файлы и проекты в безопасности.'
        }
        if (overlayEta) {
          overlayEta.textContent = warning || (eta ? `Ожидаемое завершение: ${eta}` : '')
          overlayEta.hidden = !overlayEta.textContent
        }
        renderComponents(overlayList, state)
        if (!overlay.open) {
          dialog?.close()
          overlay.showModal()
        }
      } else if (overlay.open) {
        overlay.close()
      }
    }

    const failed = !state.reachable && state.attemptedAt !== null
    const showBar = !isBlocking && (failed || state.mode !== 'operational' || Boolean(activeAnnouncement))
    bar.hidden = !showBar
    if (showBar) {
      const level = state.mode !== 'operational' ? state.mode : (activeAnnouncement?.severity ?? 'info')
      barDot.dataset.level = failed ? 'warning' : level
      barCopy.textContent = warning || (state.mode !== 'operational'
        ? state.title || MODE_TITLES[state.mode]
        : activeAnnouncement?.title || '')
      if (barMeta) {
        const meta = state.mode !== 'operational' ? eta : ''
        barMeta.textContent = meta
        barMeta.hidden = !meta
      }
      if (barCta) {
        const hasCta = state.mode === 'operational' && Boolean(activeAnnouncement?.ctaLabel && activeAnnouncement?.ctaUrl)
        barCta.hidden = !hasCta
        if (hasCta && activeAnnouncement?.ctaLabel) barCta.textContent = activeAnnouncement.ctaLabel
      }
      if (barDismiss) {
        barDismiss.hidden = state.mode !== 'operational' || !activeAnnouncement?.dismissible
      }
    }

    if (dialogDot) dialogDot.dataset.level = state.reachable ? state.mode : 'warning'
    if (dialogTitle) dialogTitle.textContent = warning || state.title || MODE_TITLES[state.mode]
    if (dialogDesc) {
      const base = state.message || (state.mode === 'operational' ? 'Все системы работают в штатном режиме.' : '')
      const previous = state.checkedAt !== null ? 'Последний известный статус — ' + MODE_TITLES[state.mode].toLowerCase() : ''
      dialogDesc.textContent = state.reachable
        ? [base, eta ? `Ожидаемое завершение: ${eta}` : ''].filter(Boolean).join(' · ')
        : [previous, state.error].filter(Boolean).join(' · ')
      dialogDesc.hidden = !dialogDesc.textContent
    }
    renderComponents(dialogList, state)
    if (dialogNotices) {
      dialogNotices.replaceChildren()
      for (const a of notices) {
        const card = document.createElement('div')
        card.className = 'app-status-notice'
        const h = document.createElement('strong')
        h.textContent = a.title
        card.append(h)
        if (a.body) {
          const p = document.createElement('p')
          p.textContent = a.body
          card.append(p)
        }
        dialogNotices.append(card)
      }
      dialogNotices.hidden = notices.length === 0
    }
  }

  trigger.addEventListener('click', () => {
    if (dialog && typeof dialog.showModal === 'function') dialog.showModal()
  })
  barCta?.addEventListener('click', () => {
    if (activeAnnouncement?.ctaUrl) {
      try {
        const parsed = new URL(activeAnnouncement.ctaUrl)
        if (parsed.protocol === 'https:') window.open(parsed.toString(), '_blank', 'noopener,noreferrer')
      } catch {}
    }
  })
  barDismiss?.addEventListener('click', () => {
    if (activeAnnouncement?.dismissible) {
      dismissed.add(activeAnnouncement.id)
      saveDismissed(dismissed)
      if (current) render(current)
    }
  })
  dialogClose?.addEventListener('click', () => dialog?.close())
  dialog?.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close()
  })
  dialogRefresh?.addEventListener('click', () => {
    dialogRefresh.disabled = true
    void statusApi.refresh().then(render).finally(() => { dialogRefresh.disabled = false })
  })
  overlayRetry?.addEventListener('click', () => {
    overlayRetry.disabled = true
    void statusApi.refresh().then(render).finally(() => { overlayRetry.disabled = false })
  })
  overlayBypass?.addEventListener('click', () => {
    bypassedMaintenance = true
    if (current) render(current)
  })

  // Refresh ETA label every 30s without network call.
  const timer = window.setInterval(() => {
    if (current && (current.etaAt || current.mode !== 'operational')) render(current)
  }, 30_000)
  window.addEventListener('beforeunload', () => window.clearInterval(timer), { once: true })

  void statusApi.getState().then(render).catch(() => {})
  statusApi.onStateChanged(render)
}

initAppStatusUi()
