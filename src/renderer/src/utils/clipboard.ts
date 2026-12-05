/**
 * Copies text to the system clipboard, preferring Electron's native IPC
 * clipboard when available and falling back to Web Clipboard / execCommand.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false

  try {
    const res = await window.api?.workspace?.writeClipboardText?.(text)
    if (res?.ok) return true
  } catch {
    // Fall back to browser clipboard APIs.
  }

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall back to execCommand when document lacks focus or permission.
  }

  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.left = '-9999px'
    textarea.style.opacity = '0'
    document.body.append(textarea)
    textarea.select()
    const copied = document.execCommand('copy')
    textarea.remove()
    return copied
  } catch {
    return false
  }
}

/**
 * Reads plain text from the system clipboard, using Electron's native IPC
 * clipboard when available and falling back to Web Clipboard API.
 */
export async function readTextFromClipboard(): Promise<string> {
  try {
    const res = await window.api?.workspace?.readClipboardText?.()
    if (typeof res?.text === 'string' && !res.error) return res.text
  } catch {
    // Fall back to browser clipboard API.
  }

  try {
    if (navigator.clipboard?.readText) {
      return await navigator.clipboard.readText()
    }
  } catch {
    // Ignore clipboard read denial.
  }

  return ''
}
