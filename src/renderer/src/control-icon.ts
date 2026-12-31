type ControlIcon =
  | 'add' | 'minus' | 'close' | 'complete' | 'revert' | 'refresh' | 'warning' | 'play' | 'more'
  | 'chevron' | 'chevron-up' | 'chevron-left' | 'chevron-right'
  | 'arrow-left' | 'arrow-right' | 'arrow-down' | 'send' | 'folder' | 'wallet'

/** Decorative SVG mask. The control owns its accessible name. */
export function controlIcon(name: ControlIcon): HTMLSpanElement {
  const icon = document.createElement('span')
  icon.className = `pack-icon control-icon icon-${name}`
  icon.ariaHidden = 'true'
  return icon
}

export function selectWithIcon(select: HTMLSelectElement): HTMLSpanElement {
  const wrap = document.createElement('span')
  wrap.className = 'select-with-icon'
  wrap.append(select, controlIcon('chevron'))
  return wrap
}
