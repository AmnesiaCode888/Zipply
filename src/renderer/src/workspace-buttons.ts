import { showButtonMenu, type ContextMenuEntry } from './context-menu'

export function createIconButton(
  iconClass: string,
  title: string,
  onClick: () => void,
  label?: string
): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = label ? 'ws-btn ws-btn-ghost' : 'ws-icon-btn'
  btn.title = title
  btn.ariaLabel = title
  const icon = document.createElement('span')
  icon.className = `ui-icon pack-icon ${iconClass}`
  icon.ariaHidden = 'true'
  btn.append(icon)
  if (label) {
    const text = document.createElement('span')
    text.textContent = label
    btn.append(text)
  }
  btn.addEventListener('click', onClick)
  return btn
}

export function moreButton(label: string, entries: () => ContextMenuEntry[]): HTMLButtonElement {
  const button = createIconButton('icon-more', label, () => {
    const choices = entries()
    if (choices.length) showButtonMenu(button, choices)
  })
  button.ariaHasPopup = 'menu'
  button.ariaExpanded = 'false'
  return button
}
