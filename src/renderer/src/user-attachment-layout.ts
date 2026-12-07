export const MAX_USER_MEDIA_TILES = 4
export const MAX_COLLAPSED_USER_FILES = 3
export const MIN_SINGLE_MEDIA_ASPECT = 0.75
export const MAX_SINGLE_MEDIA_ASPECT = 2.2

export interface MediaDimensionsLike {
  width?: number
  height?: number
}

export interface UserMediaLayout {
  visibleCount: number
  overflowCount: number
  totalCount: number
  singleAspectRatio: number | undefined
}

export interface UserFilesLayout {
  visibleCount: number
  hiddenCount: number
  collapsible: boolean
  expandLabel: string
}

/**
 * Clamp single-photo aspect ratio so extreme panoramic or tall screenshots
 * keep a balanced preview frame inside a user message bubble.
 */
export function clampSingleMediaAspectRatio(width?: number, height?: number): number | undefined {
  if (
    typeof width !== 'number'
    || typeof height !== 'number'
    || !Number.isFinite(width)
    || !Number.isFinite(height)
    || width <= 0
    || height <= 0
  ) {
    return undefined
  }
  const ratio = width / height
  return Math.min(MAX_SINGLE_MEDIA_ASPECT, Math.max(MIN_SINGLE_MEDIA_ASPECT, ratio))
}

/**
 * Compute tile count, +N overflow badge count, and single-photo aspect ratio
 * for a user message photo grid.
 */
export function resolveUserMediaLayout(images: readonly MediaDimensionsLike[]): UserMediaLayout {
  const totalCount = images.length
  const visibleCount = Math.min(totalCount, MAX_USER_MEDIA_TILES)
  const overflowCount = Math.max(0, totalCount - MAX_USER_MEDIA_TILES)
  const first = totalCount === 1 ? images[0] : undefined
  return {
    visibleCount,
    overflowCount,
    totalCount,
    singleAspectRatio: first ? clampSingleMediaAspectRatio(first.width, first.height) : undefined
  }
}

/**
 * Format Russian toggle label for collapsed extra files inside a user message.
 */
export function formatExtraFilesLabel(hiddenCount: number): string {
  const count = Math.max(0, Math.floor(hiddenCount))
  const mod100 = count % 100
  const mod10 = count % 10
  if (mod100 >= 11 && mod100 <= 14) return `Ещё ${count} файлов`
  if (mod10 === 1) return `Ещё ${count} файл`
  if (mod10 >= 2 && mod10 <= 4) return `Ещё ${count} файла`
  return `Ещё ${count} файлов`
}

/**
 * Compute visible vs collapsible file counts for a user message bubble.
 */
export function resolveUserFilesLayout(totalFiles: number): UserFilesLayout {
  const total = Math.max(0, Math.floor(totalFiles))
  if (total <= MAX_COLLAPSED_USER_FILES) {
    return {
      visibleCount: total,
      hiddenCount: 0,
      collapsible: false,
      expandLabel: ''
    }
  }
  const hiddenCount = total - MAX_COLLAPSED_USER_FILES
  return {
    visibleCount: MAX_COLLAPSED_USER_FILES,
    hiddenCount,
    collapsible: true,
    expandLabel: formatExtraFilesLabel(hiddenCount)
  }
}
