import { resolveTargetFileIcon } from './file-icons'

export function createFileBadgeNode(target: string, toolIconClass?: string): HTMLElement | null {
  const resolved = resolveTargetFileIcon(target, toolIconClass)
  if (!resolved) return null
  if (resolved.url) {
    const img = document.createElement('img')
    img.className = 'activity-file-icon'
    img.src = resolved.url
    img.alt = ''
    img.draggable = false
    return img
  }
  if (resolved.fallbackClass) {
    const span = document.createElement('span')
    span.className = `activity-file-icon pack-icon ${resolved.fallbackClass}`
    span.ariaHidden = 'true'
    return span
  }
  return null
}
