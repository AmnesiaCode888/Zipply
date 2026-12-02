import { execFile as nodeExecFile } from 'child_process'
import { promisify } from 'util'
import type {
  VoiceActionCall,
  VoiceMediaCommand,
  VoiceSystemCommand
} from '../../../shared/voiceAssistant'
import { OsAppResolver, type ShellLike } from './OsAppResolver'

const execFileAsync = promisify(nodeExecFile)

export interface ClipboardLike {
  writeText(text: string): void
}

export interface VoiceActionResult {
  ok: boolean
  title: string
  detail?: string
  spokenText: string
  fallbackToAgent?: boolean
}

export interface VoiceActionExecutorDeps {
  platform?: NodeJS.Platform
  appResolver?: OsAppResolver
  shell?: ShellLike
  clipboard?: ClipboardLike
  execFile?: (file: string, args: readonly string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>
}

const WINDOWS_MEDIA_KEYCODES: Record<VoiceMediaCommand, number> = {
  play_pause: 0xb3,
  next: 0xb0,
  prev: 0xb1,
  mute: 0xad,
  vol_up: 0xaf,
  vol_down: 0xae
}

const MEDIA_LABELS: Record<VoiceMediaCommand, string> = {
  play_pause: 'Пауза или воспроизведение',
  next: 'Следующий трек',
  prev: 'Предыдущий трек',
  mute: 'Звук выключен или включён',
  vol_up: 'Громкость увеличена',
  vol_down: 'Громкость уменьшена'
}

function getElectronShell(): ShellLike | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as { shell?: ShellLike }
    if (electron && typeof electron === 'object' && electron.shell) {
      return electron.shell
    }
  } catch {
    // Outside Electron
  }
  return undefined
}

function getElectronClipboard(): ClipboardLike | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as { clipboard?: ClipboardLike }
    if (electron && typeof electron === 'object' && electron.clipboard) {
      return electron.clipboard
    }
  } catch {
    // Outside Electron
  }
  return undefined
}

async function defaultExecFile(
  file: string,
  args: readonly string[],
  timeoutMs = 5000
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, [...args], { timeout: timeoutMs, windowsHide: true })
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
}

/**
 * Executes OS-level voice actions with injectable dependencies and safe fallback hints.
 */
export class VoiceActionExecutor {
  private readonly platform: NodeJS.Platform
  private readonly appResolver: OsAppResolver
  private readonly customShell?: ShellLike
  private readonly customClipboard?: ClipboardLike
  private readonly execFile: (file: string, args: readonly string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>

  constructor(deps: VoiceActionExecutorDeps = {}) {
    this.platform = deps.platform ?? process.platform
    this.customShell = deps.shell
    this.customClipboard = deps.clipboard
    this.execFile = deps.execFile ?? defaultExecFile
    this.appResolver = deps.appResolver ?? new OsAppResolver({ platform: this.platform, shell: deps.shell })
  }

  private getShell(): ShellLike | undefined {
    return this.customShell ?? getElectronShell()
  }

  private getClipboard(): ClipboardLike | undefined {
    return this.customClipboard ?? getElectronClipboard()
  }

  async execute(action: VoiceActionCall): Promise<VoiceActionResult> {
    switch (action.kind) {
      case 'open_target':
        return this.executeOpenTarget(action)
      case 'web_search_browser':
        return this.executeWebSearchBrowser(action)
      case 'media_control':
        return this.executeMediaControl(action.mediaCommand)
      case 'system_action':
        return this.executeSystemAction(action.systemCommand)
      case 'clipboard_write':
        return this.executeClipboardWrite(action.text)
      default:
        return {
          ok: false,
          title: 'Неизвестное действие',
          spokenText: 'Не удалось распознать системное действие, передаю задачу агенту.',
          fallbackToAgent: true
        }
    }
  }

  private async executeOpenTarget(action: VoiceActionCall): Promise<VoiceActionResult> {
    const kind = action.targetKind ?? (action.url ? 'url' : 'app')
    const result = await this.appResolver.openTarget(kind, action.query, action.url, this.getShell())
    if (!result.ok) {
      return {
        ok: false,
        title: result.title,
        detail: result.detail,
        spokenText: result.title,
        fallbackToAgent: result.fallbackToAgent ?? false
      }
    }
    return {
      ok: true,
      title: result.title,
      detail: result.detail,
      spokenText: `${result.title}.`
    }
  }

  private async executeWebSearchBrowser(action: VoiceActionCall): Promise<VoiceActionResult> {
    const query = (action.query || '').trim()
    if (!query) {
      return {
        ok: false,
        title: 'Пустой поисковый запрос',
        spokenText: 'Уточните, что именно нужно найти в браузере.',
        fallbackToAgent: true
      }
    }
    const shell = this.getShell()
    if (!shell) {
      return {
        ok: false,
        title: 'Системный браузер недоступен',
        spokenText: 'Не удалось открыть системный браузер.'
      }
    }
    const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`
    await shell.openExternal(searchUrl)
    return {
      ok: true,
      title: `Поиск в браузере: ${query}`,
      detail: searchUrl,
      spokenText: `Ищу в браузере: ${query}.`
    }
  }

  private async executeMediaControl(command?: VoiceMediaCommand): Promise<VoiceActionResult> {
    if (!command || !(command in WINDOWS_MEDIA_KEYCODES)) {
      return {
        ok: false,
        title: 'Неизвестная медиакоманда',
        spokenText: 'Не удалось определить команду управления медиа.',
        fallbackToAgent: true
      }
    }

    try {
      if (this.platform === 'win32') {
        const vk = WINDOWS_MEDIA_KEYCODES[command]
        await this.execFile('powershell', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(New-Object -ComObject WScript.Shell).SendKeys([char]${vk})`
        ])
      } else if (this.platform === 'darwin') {
        await this.executeMacMediaControl(command)
      } else {
        await this.executeLinuxMediaControl(command)
      }
      const label = MEDIA_LABELS[command]
      return {
        ok: true,
        title: label,
        spokenText: `${label}.`
      }
    } catch (error) {
      return {
        ok: false,
        title: 'Ошибка управления медиа',
        detail: error instanceof Error ? error.message : String(error),
        spokenText: 'Не удалось выполнить медиакоманду.'
      }
    }
  }

  private async executeMacMediaControl(command: VoiceMediaCommand): Promise<void> {
    const scriptMap: Record<VoiceMediaCommand, string> = {
      play_pause: 'tell application "System Events" to key code 16 using {command down}',
      next: 'tell application "Music" to next track',
      prev: 'tell application "Music" to previous track',
      mute: 'set volume output muted not (output muted of (get volume settings))',
      vol_up: 'set volume output volume ((output volume of (get volume settings)) + 10)',
      vol_down: 'set volume output volume ((output volume of (get volume settings)) - 10)'
    }
    await this.execFile('osascript', ['-e', scriptMap[command]])
  }

  private async executeLinuxMediaControl(command: VoiceMediaCommand): Promise<void> {
    const cmdMap: Record<VoiceMediaCommand, [string, string[]]> = {
      play_pause: ['playerctl', ['play-pause']],
      next: ['playerctl', ['next']],
      prev: ['playerctl', ['previous']],
      mute: ['pactl', ['set-sink-mute', '@DEFAULT_SINK@', 'toggle']],
      vol_up: ['pactl', ['set-sink-volume', '@DEFAULT_SINK@', '+5%']],
      vol_down: ['pactl', ['set-sink-volume', '@DEFAULT_SINK@', '-5%']]
    }
    const [bin, args] = cmdMap[command]
    await this.execFile(bin, args)
  }

  private async executeSystemAction(command?: VoiceSystemCommand): Promise<VoiceActionResult> {
    if (!command || !['lock', 'minimize_all', 'screenshot'].includes(command)) {
      return {
        ok: false,
        title: 'Неизвестная системная команда',
        spokenText: 'Не удалось распознать системную команду.',
        fallbackToAgent: true
      }
    }

    try {
      if (this.platform === 'win32') {
        await this.executeWindowsSystemAction(command)
      } else if (this.platform === 'darwin') {
        await this.executeMacSystemAction(command)
      } else {
        await this.executeLinuxSystemAction(command)
      }
      const titles: Record<VoiceSystemCommand, string> = {
        lock: 'Блокирую экран',
        minimize_all: 'Сворачиваю все окна',
        screenshot: 'Открываю инструмент снимка экрана'
      }
      const title = titles[command]
      return { ok: true, title, spokenText: `${title}.` }
    } catch (error) {
      return {
        ok: false,
        title: 'Ошибка системного действия',
        detail: error instanceof Error ? error.message : String(error),
        spokenText: 'Не удалось выполнить системное действие.'
      }
    }
  }

  private async executeWindowsSystemAction(command: VoiceSystemCommand): Promise<void> {
    if (command === 'lock') {
      await this.execFile('rundll32.exe', ['user32.dll,LockWorkStation'])
      return
    }
    if (command === 'minimize_all') {
      await this.execFile('powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(New-Object -ComObject Shell.Application).MinimizeAll()'
      ])
      return
    }
    await this.execFile('explorer.exe', ['ms-screenclip:'])
  }

  private async executeMacSystemAction(command: VoiceSystemCommand): Promise<void> {
    if (command === 'lock') {
      await this.execFile('pmset', ['displaysleepnow'])
      return
    }
    if (command === 'minimize_all') {
      await this.execFile('osascript', [
        '-e',
        'tell application "System Events" to set visible of every process whose visible is true to false'
      ])
      return
    }
    await this.execFile('screencapture', ['-ic'])
  }

  private async executeLinuxSystemAction(command: VoiceSystemCommand): Promise<void> {
    if (command === 'lock') {
      await this.execFile('loginctl', ['lock-session'])
      return
    }
    if (command === 'minimize_all') {
      await this.execFile('wmctrl', ['-k', 'on'])
      return
    }
    await this.execFile('gnome-screenshot', ['-i'])
  }

  private executeClipboardWrite(text?: string): VoiceActionResult {
    const value = typeof text === 'string' ? text : ''
    if (!value) {
      return {
        ok: false,
        title: 'Нет текста для буфера обмена',
        spokenText: 'Нечего копировать в буфер обмена.'
      }
    }
    const clipboard = this.getClipboard()
    if (!clipboard) {
      return {
        ok: false,
        title: 'Буфер обмена недоступен',
        spokenText: 'Не удалось получить доступ к буферу обмена.'
      }
    }
    clipboard.writeText(value)
    return {
      ok: true,
      title: 'Скопировано в буфер обмена',
      detail: value.slice(0, 120),
      spokenText: 'Скопировала в буфер обмена.'
    }
  }
}
