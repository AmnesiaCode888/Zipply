import { app, Menu, nativeImage, Tray, type MenuItemConstructorOptions, type NativeImage } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import type { TrayAgentChatItem, TrayBehaviorSettings, TrayStateSnapshot, TrayVoiceSnapshot } from '../../shared/tray'
import type { TrayCoordinator } from './TrayCoordinator'

export type TrayBadgeKind = 'none' | 'listening' | 'working' | 'attention' | 'error'

const BADGE_RGBA: Record<Exclude<TrayBadgeKind, 'none'>, [number, number, number, number]> = {
  listening: [34, 197, 94, 255], // #22c55e
  working: [0, 136, 255, 255], // #0088ff
  attention: [245, 158, 11, 255], // #f59e0b
  error: [239, 68, 68, 255] // #ef4444
}

export function resolveTrayBadgeKind(snapshot: TrayStateSnapshot): TrayBadgeKind {
  if (snapshot.agents.some((a) => a.status === 'waiting_approval' || a.status === 'waiting_question')) {
    return 'attention'
  }
  if (snapshot.agents.some((a) => a.status === 'error') || snapshot.voice.status === 'error') {
    return 'error'
  }
  if (
    snapshot.agents.some((a) => a.status === 'working') ||
    snapshot.voice.status === 'capturing' ||
    snapshot.voice.status === 'transcribing' ||
    snapshot.voice.status === 'thinking' ||
    snapshot.voice.status === 'speaking'
  ) {
    return 'working'
  }
  if (snapshot.voice.status === 'listening' && snapshot.voice.backgroundEnabled && !snapshot.voice.micMuted) {
    return 'listening'
  }
  return 'none'
}

export function describeVoiceStatusForTray(voice: TrayVoiceSnapshot): string {
  const wake = voice.wakePhrase || 'Jarvis'
  switch (voice.status) {
    case 'listening':
      return `Слушает «${wake}»`
    case 'capturing':
      return 'Запись вопроса…'
    case 'transcribing':
      return 'Распознаю речь…'
    case 'thinking':
      return 'Джарвис думает…'
    case 'speaking':
      return 'Джарвис отвечает…'
    case 'paused_mic':
      return 'Микрофон выключен'
    case 'needs_model':
      return 'Нужна локальная модель речи'
    case 'needs_auth':
      return 'Ожидает входа в аккаунт'
    case 'error':
      return voice.detail ? `Ошибка: ${voice.detail.slice(0, 42)}` : 'Микрофон недоступен'
    case 'disabled':
    default:
      return 'Фоновый режим выключен'
  }
}

export function formatTrayTooltip(snapshot: TrayStateSnapshot): string {
  const voiceText = `Джарвис: ${describeVoiceStatusForTray(snapshot.voice)}`
  const waitingCount = snapshot.agents.filter(
    (a) => a.status === 'waiting_approval' || a.status === 'waiting_question'
  ).length
  const workingCount = snapshot.agents.filter((a) => a.status === 'working').length

  const parts = ['Zipply', voiceText]
  if (waitingCount > 0) {
    parts.push(`Ждут ответа: ${waitingCount}`)
  } else if (workingCount > 0) {
    parts.push(`Агентов в работе: ${workingCount}`)
  } else {
    parts.push('Кодинг-агенты свободны')
  }
  return parts.join(' · ')
}

function agentItemPrefix(agent: TrayAgentChatItem): string {
  switch (agent.status) {
    case 'waiting_approval':
      return '⚠ '
    case 'waiting_question':
      return '❓ '
    case 'working':
      return '● '
    case 'error':
      return '✕ '
    case 'completed':
      return '✓ '
  }
}

function formatAgentMenuLabel(agent: TrayAgentChatItem): string {
  const title = agent.title.length > 26 ? `${agent.title.slice(0, 25)}…` : agent.title
  const status = agent.statusLabel?.trim()
  return `${agentItemPrefix(agent)}${title}${status ? ` — ${status}` : ''}`
}

export function buildTrayMenuTemplate(params: {
  snapshot: TrayStateSnapshot
  settings: TrayBehaviorSettings
  isMainWindowVisible: boolean
  isPackaged: boolean
  onShowOrHide: () => void
  onToggleMic: () => void
  onToggleBackgroundVoice: (enabled: boolean) => void
  onOpenVoice: () => void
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
      label: `Джарвис · ${describeVoiceStatusForTray(snapshot.voice)}`,
      enabled: false
    },
    {
      label: snapshot.voice.micMuted ? 'Включить микрофон Джарвиса' : 'Выключить микрофон Джарвиса',
      type: 'checkbox',
      checked: !snapshot.voice.micMuted,
      click: () => params.onToggleMic()
    },
    {
      label: 'Слушать в фоне (в трее и в чатах)',
      type: 'checkbox',
      checked: settings.backgroundVoiceEnabled,
      click: (item) => params.onToggleBackgroundVoice(Boolean(item.checked))
    },
    {
      label: 'Открыть экран Джарвиса',
      click: () => params.onOpenVoice()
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
      label: 'Сворачивать в трей при закрытии (×)',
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
      voice: snapshot.voice,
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
          onToggleMic: () => this.coordinator.toggleVoiceMic(),
          onToggleBackgroundVoice: (enabled) =>
            this.coordinator.updateSettingsFromMain({ backgroundVoiceEnabled: enabled }),
          onOpenVoice: () => this.coordinator.openVoiceSection(),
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
