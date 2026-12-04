import * as fs from 'fs/promises'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { isSafeUploadRelativePath } from '../../shared/attachments'

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

export const IMAGE_EXTENSION_MIME_MAP: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  ico: 'image/x-icon'
}

const WEB_VISION_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

interface NativeImageInstance {
  isEmpty: () => boolean
  getSize: () => { width: number; height: number }
  resize: (opts: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }) => NativeImageInstance
  toPNG: () => Buffer
  toJPEG: (quality: number) => Buffer
}

interface NativeImageStatic {
  createFromBuffer: (buffer: Buffer) => NativeImageInstance
}

function getElectronNativeImage(): NativeImageStatic | null {
  try {
    // Loaded lazily so Node-only tests run without Electron bindings.
    const electron = require('electron') as { nativeImage?: NativeImageStatic }
    return electron?.nativeImage ?? null
  } catch {
    return null
  }
}

export function detectImageMime(bytes: Buffer): { mime: string; extension: string } | null {
  if (!bytes.length) return null
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { mime: 'image/png', extension: 'png' }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', extension: 'jpg' }
  }
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return { mime: 'image/gif', extension: 'gif' }
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', extension: 'webp' }
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mime: 'image/bmp', extension: 'bmp' }
  }
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return { mime: 'image/x-icon', extension: 'ico' }
  }
  return null
}

function imageType(bytes: Buffer): { mime: string; extension: string } {
  if (bytes.length > MAX_IMAGE_BYTES || !bytes.length) throw new Error('Изображение должно быть не больше 20 МБ.')
  const detected = detectImageMime(bytes)
  if (detected && WEB_VISION_MIMES.has(detected.mime)) return detected
  throw new Error('Поддерживаются только изображения PNG, JPEG, GIF и WebP.')
}

export function inspectImageDimensions(bytes: Buffer): { width?: number; height?: number } {
  const detected = detectImageMime(bytes)
  if (detected?.mime === 'image/png' && bytes.length >= 24) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  }
  if (detected?.mime === 'image/gif' && bytes.length >= 10) {
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
  }
  const nativeImage = getElectronNativeImage()
  if (nativeImage) {
    try {
      const img = nativeImage.createFromBuffer(bytes)
      if (!img.isEmpty()) {
        const size = img.getSize()
        if (size.width > 0 && size.height > 0) return size
      }
    } catch {
      // Ignore malformed image metadata
    }
  }
  return {}
}

export function normalizeImageForModel(
  bytes: Buffer,
  extOrName = '',
  maxBytes = MAX_IMAGE_BYTES
): { mime: string; bytes: Buffer; width?: number; height?: number } {
  if (!bytes.length) throw new Error('Изображение не может быть пустым.')
  const detected = detectImageMime(bytes)
  const dims = inspectImageDimensions(bytes)

  if (detected && WEB_VISION_MIMES.has(detected.mime) && bytes.length <= maxBytes) {
    return { mime: detected.mime, bytes, ...dims }
  }

  const nativeImage = getElectronNativeImage()
  if (nativeImage) {
    try {
      const img = nativeImage.createFromBuffer(bytes)
      if (!img.isEmpty()) {
        const size = img.getSize()
        const png = img.toPNG()
        if (png.length > 0 && png.length <= maxBytes) {
          return { mime: 'image/png', bytes: png, width: size.width || dims.width, height: size.height || dims.height }
        }
        for (const maxSide of [2048, 1600, 1280, 960]) {
          const longest = Math.max(size.width, size.height)
          const scaled = longest > maxSide
            ? (size.width >= size.height ? img.resize({ width: maxSide, quality: 'better' }) : img.resize({ height: maxSide, quality: 'better' }))
            : img
          const scaledSize = scaled.getSize()
          for (const quality of [88, 76, 64]) {
            const jpg = scaled.toJPEG(quality)
            if (jpg.length > 0 && jpg.length <= maxBytes) {
              return { mime: 'image/jpeg', bytes: jpg, width: scaledSize.width, height: scaledSize.height }
            }
          }
        }
      }
    } catch {
      // Fall through to validation error
    }
  }

  if (bytes.length > maxBytes) {
    throw new Error(`Изображение должно быть не больше ${Math.round(maxBytes / (1024 * 1024))} МБ.`)
  }
  if (detected) {
    return { mime: detected.mime, bytes, ...dims }
  }
  const cleanExt = path.extname(extOrName).replace(/^\./, '').toLowerCase() || extOrName.replace(/^\./, '').toLowerCase()
  if (IMAGE_EXTENSION_MIME_MAP[cleanExt]) {
    return { mime: IMAGE_EXTENSION_MIME_MAP[cleanExt], bytes, ...dims }
  }
  throw new Error('Поддерживаются только изображения PNG, JPEG, GIF и WebP.')
}

async function uploadDirectory(workspace: string, create: boolean): Promise<string> {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('Рабочая папка не указана.')
  const root = await fs.realpath(workspace)
  const dir = path.join(root, '.zipply', 'uploads')
  if (create) {
    const parent = path.join(root, '.zipply')
    await fs.mkdir(parent, { recursive: true })
    const realParent = await fs.realpath(parent)
    if (path.dirname(realParent) !== root) throw new Error('Папка загрузок находится вне рабочей папки.')
    await fs.mkdir(path.join(realParent, 'uploads'), { recursive: true })
  }
  const realDir = await fs.realpath(dir)
  const relative = path.relative(root, realDir)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Папка загрузок находится вне рабочей папки.')
  return realDir
}

export async function saveImage(workspace: string, name: string, input: Uint8Array): Promise<{ name: string; path: string }> {
  if (!(input instanceof Uint8Array) || input.byteLength > MAX_IMAGE_BYTES) throw new Error('Изображение должно быть не больше 20 МБ.')
  const bytes = Buffer.from(input)
  const { extension } = imageType(bytes)
  const dir = await uploadDirectory(workspace, true)
  const filename = `${randomUUID()}.${extension}`
  await fs.writeFile(path.join(dir, filename), bytes, { flag: 'wx' })
  return { name: typeof name === 'string' ? name.split(/[\\/]/).pop()?.slice(0, 255) || filename : filename, path: `.zipply/uploads/${filename}` }
}

export async function readImageRaw(workspace: string, relativePath: string): Promise<{ bytes: Buffer; mime: string }> {
  if (!isSafeUploadRelativePath(relativePath)) throw new Error('Недопустимый путь к изображению.')
  const dir = await uploadDirectory(workspace, false)
  const target = path.join(dir, path.basename(relativePath))
  const realTarget = await fs.realpath(target)
  if (path.dirname(realTarget) !== dir) throw new Error('Изображение находится вне папки загрузок.')
  const stat = await fs.stat(realTarget)
  if (!stat.isFile() || stat.size > 50 * 1024 * 1024) throw new Error('Изображение слишком велико.')
  const bytes = await fs.readFile(realTarget)
  const normalized = normalizeImageForModel(bytes, path.extname(relativePath), MAX_IMAGE_BYTES)
  return { bytes: normalized.bytes, mime: normalized.mime }
}

export async function readImage(workspace: string, relativePath: string): Promise<string> {
  const { bytes, mime } = await readImageRaw(workspace, relativePath)
  return `data:${mime};base64,${bytes.toString('base64')}`
}

// Project images are read only after resolving symlinks inside the workspace.
export async function readWorkspaceImage(workspace: string, relativePath: string): Promise<string> {
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath)) throw new Error('Недопустимый путь к изображению.')
  const root = await fs.realpath(workspace || process.cwd())
  const target = await fs.realpath(path.resolve(root, relativePath))
  const relative = path.relative(root, target)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Изображение находится вне рабочей папки.')
  const stat = await fs.stat(target)
  if (!stat.isFile() || stat.size > 50 * 1024 * 1024) throw new Error('Изображение должно быть не больше 50 МБ.')
  const bytes = await fs.readFile(target)
  const normalized = normalizeImageForModel(bytes, path.extname(target), MAX_IMAGE_BYTES)
  return `data:${normalized.mime};base64,${normalized.bytes.toString('base64')}`
}
