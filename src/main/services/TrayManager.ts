import { app, Menu, nativeImage, Tray, type MenuItemConstructorOptions, type NativeImage } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import type { TrayAgentChatItem, TrayBehaviorSettings, TrayStateSnapshot } from '../../shared/tray'
import type { TrayCoordinator } from './TrayCoordinator'

export type TrayBadgeKind = 'none' | 'working' | 'attention' | 'error'

const BADGE_RGBA: Record<Exclude<TrayBadgeKind, 'none'>, [number, number, number, number]> = {
  working: [41, 152, 255, 255], // #2998ff
  attention: [245, 158, 11, 255], // #f59e0b
  error: [239, 68, 68, 255] // #ef4444
}

export function resolveTrayBadgeKind(snapshot: TrayStateSnapshot): TrayBadgeKind {
  if (snapshot.agents.some((a) => a.status === 'waiting_approval' || a.status === 'waiting_question')) {
    return 'attention'
  }
  if (snapshot.agents.some((a) => a.status === 'error')) {
    return 'error'
  }
  if (
    snapshot.agents.some((a) => a.status === 'working')
  ) {
    return 'working'
  }
  return 'none'
}

export function formatTrayTooltip(snapshot: TrayStateSnapshot): string {
  const waitingCount = snapshot.agents.filter(
    (a) => a.status === 'waiting_approval' || a.status === 'waiting_question'
  ).length
  const workingCount = snapshot.agents.filter((a) => a.status === 'working').length

  const parts = ['Zipply']
  if (waitingCount > 0) {
    parts.push(`Ждут ответа: ${waitingCount}`)
  } else if (workingCount > 0) {
    parts.push(`Агентов в работе: ${workingCount}`)
  } else {
    parts.push('Кодинг-агенты свободны')
  }
  return parts.join(' · ')
}

function agentStatusLabel(agent: TrayAgentChatItem): string {
  switch (agent.status) {
    case 'waiting_approval':
      return 'Ждёт подтверждения'
    case 'waiting_question':
      return 'Ждёт ответа'
    case 'working':
      return 'В работе'
    case 'error':
      return 'Ошибка'
    case 'completed':
      return 'Готово'
  }
}

function formatAgentMenuLabel(agent: TrayAgentChatItem): string {
  const title = agent.title.length > 26 ? `${agent.title.slice(0, 25)}…` : agent.title
  const status = agent.statusLabel?.trim() || agentStatusLabel(agent)
  return `${title} — ${status}`
}

export function buildTrayMenuTemplate(params: {
  snapshot: TrayStateSnapshot
  settings: TrayBehaviorSettings
  isMainWindowVisible: boolean
  isPackaged: boolean
  onShowOrHide: () => void
  onOpenChat: (sessionId: string) => void
  onCancelChat: (sessionId: string) => void
  onToggleCloseToTray: (enabled: boolean) => void
  onToggleLaunchAtStartup: (enabled: boolean) => void
  onQuit: () => void
}): MenuItemConstructorOptions[] {
  const { snapshot, settings } = params
  const waitingCount = snapshot.agents.filter(
    (a) => a.status === 'waiting_approval' || a.status === 'waiting_question'
  ).length
  const workingAgents = snapshot.agents.filter((a) => a.status === 'working')
  const visibleAgents = snapshot.agents.slice(0, 6)

  const agentSummary =
    waitingCount > 0
      ? `Кодинг-агенты · Ждут ответа: ${waitingCount}`
      : workingAgents.length > 0
        ? `Кодинг-агенты · В работе: ${workingAgents.length}`
        : visibleAgents.length > 0
          ? 'Кодинг-агенты · Недавние'
          : 'Кодинг-агенты · Свободны'

  const template: MenuItemConstructorOptions[] = [
    {
      label: params.isMainWindowVisible ? 'Открыть и сфокусировать Zipply' : 'Открыть Zipply',
      click: () => params.onShowOrHide()
    },
    { type: 'separator' },
    {
      label: agentSummary,
      enabled: false
    }
  ]

  if (visibleAgents.length > 0) {
    for (const agent of visibleAgents) {
      template.push({
        label: formatAgentMenuLabel(agent),
        click: () => params.onOpenChat(agent.sessionId)
      })
    }
    if (workingAgents.length > 0) {
      template.push({
        label: 'Остановить активного агента',
        submenu: workingAgents.slice(0, 6).map((agent) => ({
          label: `Остановить: ${agent.title}`,
          click: () => params.onCancelChat(agent.sessionId)
        }))
      })
    }
  }

  template.push(
    { type: 'separator' },
    {
      label: 'Сворачивать в трей при закрытии окна',
      type: 'checkbox',
      checked: settings.closeToTray,
      click: (item) => params.onToggleCloseToTray(Boolean(item.checked))
    },
    {
      label: 'Запускать вместе с системой в трее',
      type: 'checkbox',
      checked: settings.launchAtStartup,
      enabled: params.isPackaged || process.platform === 'win32' || process.platform === 'darwin',
      click: (item) => params.onToggleLaunchAtStartup(Boolean(item.checked))
    },
    { type: 'separator' },
    {
      label: 'Выход из Zipply',
      click: () => params.onQuit()
    }
  )

  return template
}

function drawBadgeOnBgraBitmap(
  buffer: Buffer,
  width: number,
  height: number,
  rgba: [number, number, number, number]
): void {
  const radius = Math.max(4, Math.round(width * 0.19))
  const ringRadius = radius + 1.5
  const cx = width - radius - 1
  const cy = height - radius - 1
  const [r, g, b, a] = rgba
  const alpha = a / 255

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - cx
      const dy = y - cy
      const dist = Math.hypot(dx, dy)
      if (dist > ringRadius) continue
      const idx = (y * width + x) * 4
      if (dist <= radius) {
        const inv = 1 - alpha
        buffer[idx] = Math.round(b * alpha + buffer[idx] * inv)
        buffer[idx + 1] = Math.round(g * alpha + buffer[idx + 1] * inv)
        buffer[idx + 2] = Math.round(r * alpha + buffer[idx + 2] * inv)
        buffer[idx + 3] = Math.max(buffer[idx + 3], a)
      } else {
        // Dark crisp halo around status dot
        buffer[idx] = 16
        buffer[idx + 1] = 16
        buffer[idx + 2] = 16
        buffer[idx + 3] = 245
      }
    }
  }
}

export class TrayManager {
  private tray: Tray | null = null
  private unsubscribe?: () => void
  private iconCache = new Map<TrayBadgeKind, NativeImage>()
  private lastBadge: TrayBadgeKind | null = null
  private lastTooltip = ''
  private lastMenuSignature = ''

  constructor(
    private readonly coordinator: TrayCoordinator,
    private readonly options: {
      isWindowVisible: () => boolean
      isPackaged: boolean
      enabled?: boolean
      iconPath?: string
    }
  ) {}

  public isAvailable(): boolean {
    return this.tray !== null && !this.tray.isDestroyed()
  }

  public start(): void {
    if (this.options.enabled === false || this.tray) return
    try {
      const baseIcon = this.loadBaseIcon()
      if (baseIcon.isEmpty()) throw new Error('Не найдена иконка трея.')
      this.tray = new Tray(baseIcon)
      if (process.platform !== 'darwin') {
        this.tray.on('click', () => {
          this.coordinator.showMainWindow()
        })
        this.tray.on('double-click', () => {
          this.coordinator.showMainWindow()
        })
      }
      this.unsubscribe = this.coordinator.subscribe((snapshot) => this.refresh(snapshot))
      if (!this.isAvailable()) this.dispose()
    } catch (error) {
      this.dispose()
      console.warn('[TrayManager] Не удалось создать иконку трея:', error)
    }
  }

  public refresh(snapshot?: TrayStateSnapshot): void {
    if (!this.tray) return
    try {
      if (this.tray.isDestroyed()) throw new Error('Иконка трея недоступна.')
      this.updateTray(snapshot ?? this.coordinator.getSnapshot())
    } catch (error) {
      console.warn('[TrayManager] Не удалось обновить трей:', error)
      this.dispose()
      this.coordinator.showMainWindow()
    }
  }

  private updateTray(snapshot: TrayStateSnapshot): void {
    if (!this.tray) return
    const badge = resolveTrayBadgeKind(snapshot)
    if (badge !== this.lastBadge) {
      this.lastBadge = badge
      this.tray.setImage(this.getBadgedIcon(badge))
    }

    const tooltip = formatTrayTooltip(snapshot)
    if (tooltip !== this.lastTooltip) {
      this.lastTooltip = tooltip
      this.tray.setToolTip(tooltip)
    }

    const settings = this.coordinator.getSettings()
    const visible = this.options.isWindowVisible()
    const signature = JSON.stringify({
      agents: snapshot.agents.map((a) => [a.sessionId, a.title, a.status, a.statusLabel]),
      settings,
      visible
    })
    if (signature !== this.lastMenuSignature) {
      this.lastMenuSignature = signature
      const menu = Menu.buildFromTemplate(
        buildTrayMenuTemplate({
          snapshot,
          settings,
          isMainWindowVisible: visible,
          isPackaged: this.options.isPackaged,
          onShowOrHide: () => this.coordinator.showMainWindow(),
          onOpenChat: (sessionId) => this.coordinator.openChat(sessionId),
          onCancelChat: (sessionId) => this.coordinator.cancelChat(sessionId),
          onToggleCloseToTray: (enabled) => this.coordinator.updateSettingsFromMain({ closeToTray: enabled }),
          onToggleLaunchAtStartup: (enabled) => this.coordinator.updateSettingsFromMain({ launchAtStartup: enabled }),
          onQuit: () => this.coordinator.requestQuit()
        })
      )
      this.tray.setContextMenu(menu)
    }
  }

  private loadBaseIcon(): NativeImage {
    const appPath = typeof app?.getAppPath === 'function' ? app.getAppPath() : ''
    const candidates = [
      this.options.iconPath || '',
      appPath ? path.join(appPath, 'resources', 'icon.png') : '',
      path.join(process.cwd(), 'resources', 'icon.png'),
      path.join(__dirname, '../../resources/icon.png'),
      path.join(__dirname, '../../../resources/icon.png')
    ].filter(Boolean)

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        const img = nativeImage.createFromPath(candidate)
        if (!img.isEmpty()) {
          const size = process.platform === 'darwin' ? 18 : 32
          const resized = img.resize({ width: size, height: size, quality: 'best' })
          if (process.platform === 'darwin') {
            resized.setTemplateImage(false)
          }
          return resized
        }
      }
    }
    return nativeImage.createEmpty()
  }

  private getBadgedIcon(badge: TrayBadgeKind): NativeImage {
    const cached = this.iconCache.get(badge)
    if (cached) return cached

    const base = this.loadBaseIcon()
    if (badge === 'none' || base.isEmpty()) {
      this.iconCache.set(badge, base)
      return base
    }

    try {
      const size = base.getSize()
      if (size.width <= 0 || size.height <= 0) {
        this.iconCache.set(badge, base)
        return base
      }
      const bitmap = Buffer.from(base.toBitmap())
      drawBadgeOnBgraBitmap(bitmap, size.width, size.height, BADGE_RGBA[badge])
      const badged = nativeImage.createFromBitmap(bitmap, { width: size.width, height: size.height })
      this.iconCache.set(badge, badged)
      return badged
    } catch {
      this.iconCache.set(badge, base)
      return base
    }
  }

  public dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    const tray = this.tray
    this.tray = null
    try {
      if (tray && !tray.isDestroyed()) tray.destroy()
    } catch (error) {
      console.warn('[TrayManager] Не удалось удалить иконку трея:', error)
    }
    this.iconCache.clear()
    this.lastBadge = null
    this.lastTooltip = ''
    this.lastMenuSignature = ''
  }
}
