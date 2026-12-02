import fs from 'fs/promises'
import os from 'os'
import path from 'path'

export interface ScreenThumbnailLike {
  isEmpty?: () => boolean
  getSize?: () => { width: number; height: number }
  toJPEG: (quality: number) => Buffer
  toPNG: () => Buffer
}

export interface ScreenSourceLike {
  id: string
  display_id?: string
  thumbnail: ScreenThumbnailLike
}

export interface ScreenDisplayLike {
  id: number | string
  size?: { width: number; height: number }
  bounds?: { x: number; y: number; width: number; height: number }
  scaleFactor?: number
}

export interface VoiceScreenCaptureDeps {
  getCursorDisplay?: () => ScreenDisplayLike | undefined
  getScreenSources?: (thumbnailSize: { width: number; height: number }) => Promise<ScreenSourceLike[]>
  writeClipboardImage?: (thumbnail: ScreenThumbnailLike) => void
  resolveScreenshotsDir?: () => string
  now?: () => Date
}

export interface VoiceScreenBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface VoiceScreenVisionResult {
  dataUrl: string
  width: number
  height: number
  displayBounds?: VoiceScreenBounds
  scaleFactor?: number
}

export interface VoiceFastScreenshotResult {
  filePath: string
  fileName: string
  copiedToClipboard: boolean
}

function getElectronModule(): typeof import('electron') | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('electron') as typeof import('electron')
  } catch {
    return null
  }
}

function formatTimestampForFile(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('-')
}

function pickBestSource(sources: readonly ScreenSourceLike[], display?: ScreenDisplayLike): ScreenSourceLike {
  if (display !== undefined) {
    const targetId = String(display.id)
    const matched = sources.find((s) => String(s.display_id ?? '') === targetId)
    if (matched) return matched
  }
  return sources[0]
}

/**
 * Provides fast active-screen capture for multimodal vision (`see_screen`) and
 * one-shot clipboard + disk saving (`screenshot`).
 */
export class VoiceScreenService {
  private readonly deps: VoiceScreenCaptureDeps

  constructor(deps: VoiceScreenCaptureDeps = {}) {
    this.deps = deps
  }

  private getCursorDisplay(): ScreenDisplayLike | undefined {
    if (this.deps.getCursorDisplay) return this.deps.getCursorDisplay()
    const electron = getElectronModule()
    if (!electron?.screen) return undefined
    try {
      const point = electron.screen.getCursorScreenPoint()
      return electron.screen.getDisplayNearestPoint(point)
    } catch {
      return electron.screen.getPrimaryDisplay?.()
    }
  }

  private async getSources(thumbnailSize: { width: number; height: number }): Promise<ScreenSourceLike[]> {
    if (this.deps.getScreenSources) {
      return this.deps.getScreenSources(thumbnailSize)
    }
    const electron = getElectronModule()
    if (!electron?.desktopCapturer) {
      throw new Error('Захват экрана недоступен в этом окружении.')
    }
    return electron.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize
    })
  }

  private writeClipboard(thumbnail: ScreenThumbnailLike): boolean {
    try {
      if (this.deps.writeClipboardImage) {
        this.deps.writeClipboardImage(thumbnail)
        return true
      }
      const electron = getElectronModule()
      if (electron?.clipboard) {
        electron.clipboard.writeImage(thumbnail as unknown as Electron.NativeImage)
        return true
      }
    } catch {
      /* ignore clipboard error */
    }
    return false
  }

  private resolveTargetDir(): string {
    if (this.deps.resolveScreenshotsDir) return this.deps.resolveScreenshotsDir()
    const electron = getElectronModule()
    try {
      const pictures = electron?.app?.getPath('pictures')
      if (pictures) return path.join(pictures, 'Screenshots')
    } catch {
      /* ignore */
    }
    try {
      const desktop = electron?.app?.getPath('desktop')
      if (desktop) return desktop
    } catch {
      /* ignore */
    }
    return path.join(os.tmpdir(), 'zipply-screenshots')
  }

  async captureForVision(): Promise<VoiceScreenVisionResult> {
    const display = this.getCursorDisplay()
    const sources = await this.getSources({ width: 1280, height: 720 })
    if (!sources || sources.length === 0) {
      throw new Error('Не удалось получить изображение экрана.')
    }
    const source = pickBestSource(sources, display)
    if (!source?.thumbnail || source.thumbnail.isEmpty?.()) {
      throw new Error('Экран недоступен для просмотра.')
    }
    const jpeg = source.thumbnail.toJPEG(78)
    const size = source.thumbnail.getSize?.() ?? { width: 1280, height: 720 }
    const scaleFactor = display?.scaleFactor ?? 1
    let displayBounds: VoiceScreenBounds = {
      x: 0,
      y: 0,
      width: Math.max(1, Math.round((display?.size?.width ?? size.width) * scaleFactor)),
      height: Math.max(1, Math.round((display?.size?.height ?? size.height) * scaleFactor))
    }
    if (display?.bounds) {
      const electron = getElectronModule()
      const screenApi = electron?.screen as
        | { dipToScreenRect?: (win: unknown, rect: VoiceScreenBounds) => VoiceScreenBounds }
        | undefined
      if (typeof screenApi?.dipToScreenRect === 'function') {
        try {
          displayBounds = screenApi.dipToScreenRect(null, display.bounds)
        } catch {
          displayBounds = {
            x: Math.round(display.bounds.x * scaleFactor),
            y: Math.round(display.bounds.y * scaleFactor),
            width: Math.max(1, Math.round(display.bounds.width * scaleFactor)),
            height: Math.max(1, Math.round(display.bounds.height * scaleFactor))
          }
        }
      } else {
        displayBounds = {
          x: Math.round(display.bounds.x * scaleFactor),
          y: Math.round(display.bounds.y * scaleFactor),
          width: Math.max(1, Math.round(display.bounds.width * scaleFactor)),
          height: Math.max(1, Math.round(display.bounds.height * scaleFactor))
        }
      }
    }
    return {
      dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
      width: size.width,
      height: size.height,
      displayBounds,
      scaleFactor
    }
  }

  async saveFastScreenshot(): Promise<VoiceFastScreenshotResult> {
    const display = this.getCursorDisplay()
    const rawW = Math.max(1280, Math.round((display?.size?.width ?? 1920) * (display?.scaleFactor ?? 1)))
    const rawH = Math.max(720, Math.round((display?.size?.height ?? 1080) * (display?.scaleFactor ?? 1)))
    const scale = Math.min(1, 1920 / rawW, 1080 / rawH)
    const targetSize = {
      width: Math.max(640, Math.round(rawW * scale)),
      height: Math.max(360, Math.round(rawH * scale))
    }

    const sources = await this.getSources(targetSize)
    if (!sources || sources.length === 0) {
      throw new Error('Не удалось сделать скриншот экрана.')
    }
    const source = pickBestSource(sources, display)
    if (!source?.thumbnail || source.thumbnail.isEmpty?.()) {
      throw new Error('Снимок экрана оказался пустым.')
    }

    const copiedToClipboard = this.writeClipboard(source.thumbnail)
    const dir = this.resolveTargetDir()
    await fs.mkdir(dir, { recursive: true })
    const fileName = `Zipply-${formatTimestampForFile(this.deps.now?.() ?? new Date())}.png`
    const filePath = path.join(dir, fileName)
    await fs.writeFile(filePath, source.thumbnail.toPNG())

    return {
      filePath,
      fileName,
      copiedToClipboard
    }
  }
}
