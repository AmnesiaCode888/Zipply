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
  return button
}
