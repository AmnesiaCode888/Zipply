import { controlIcon } from './control-icon'

/** Keep the invoker and its native popover local to the current workspace panel. */
export function workspacePopoverButton(panel: HTMLElement, label: string, icon: 'folder' | 'more'): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'ws-icon-btn ws-popover-trigger'
  button.title = button.ariaLabel = label
  button.append(controlIcon(icon))
  button.popoverTargetElement = panel
  panel.classList.add('ws-popover')
  panel.role = 'group'
  panel.ariaLabel = label
  button.ariaExpanded = 'false'
  const controls = (): HTMLElement[] => Array.from(panel.querySelectorAll<HTMLElement>(
    'button:not(:disabled), select:not(:disabled), input:not(:disabled)'
  )).filter(item => item.getClientRects().length > 0)
  panel.addEventListener('toggle', () => {
    const open = panel.matches(':popover-open')
    button.ariaExpanded = String(open)
    if (open) controls()[0]?.focus({ preventScroll: true })
  })
  panel.addEventListener('keydown', event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      panel.hidePopover()
      button.focus({ preventScroll: true })
      return
    }
    const current = panel.ownerDocument.activeElement
    if (current?.matches('input, select')) return
    const list = controls()
    if (!list.length) return
    const index = list.indexOf(current as HTMLElement)
    const next = event.key === 'ArrowDown' ? (index + 1) % list.length
      : event.key === 'ArrowUp' ? (index + list.length - 1) % list.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : -1
    if (next < 0) return
    event.preventDefault()
    list[next].focus()
  })
  return button
}
