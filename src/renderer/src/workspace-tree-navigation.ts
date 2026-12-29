/** A single tab stop for the visible tree. Re-rendering a watched directory
 * retains the last keyboard position, including while its tab is hidden. */
export function treeNavigation(host: HTMLElement) {
  const selector = 'button.ws-tree-row[data-path]'
  let last = ''
  let typeAhead = ''
  let lastKey = 0

  function update(): void {
    const target = last && host.querySelector<HTMLElement>('[data-path="' + CSS.escape(last) + '"]')
    const first = target || host.querySelector<HTMLElement>(selector)
    if (first) first.tabIndex = 0
  }

  host.addEventListener('focusin', event => {
    const row = (event.target as Element).closest<HTMLElement>(selector)
    if (!row) return
    const old = host.querySelector<HTMLElement>(selector + '[tabindex="0"]')
    if (old && old !== row) old.tabIndex = -1
    row.tabIndex = 0
    last = row.dataset.path ?? ''
  })

  host.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const row = (event.target as Element).closest<HTMLButtonElement>(selector)
    if (!row) return
    const items = [...host.querySelectorAll<HTMLButtonElement>(selector)]
    const index = items.indexOf(row)
    const expanded = row.ariaExpanded
    let next: HTMLElement | undefined
    switch (event.key) {
      case 'ArrowDown': next = items[index + 1]; break
      case 'ArrowUp': next = items[index - 1]; break
      case 'Home': next = items[0]; break
      case 'End': next = items[items.length - 1]; break
      case 'ArrowLeft':
        if (expanded === 'true') row.click()
        else next = items.slice(0, index).reverse().find(item => Number(item.ariaLevel) < Number(row.ariaLevel))
        break
      case 'ArrowRight':
        if (expanded === 'false') row.click()
        else if (expanded && Number(items[index + 1]?.ariaLevel) > Number(row.ariaLevel)) next = items[index + 1]
        break
      case 'ContextMenu':
      case 'F10': {
        if (event.key === 'F10' && !event.shiftKey) return
        const rect = row.getBoundingClientRect()
        row.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.bottom
        }))
        break
      }
      default: {
        if (event.key.length !== 1 || event.key === ' ') return
        const now = performance.now()
        const key = event.key.toLocaleLowerCase()
        typeAhead = now - lastKey < 600 && typeAhead !== key ? typeAhead + key : key
        lastKey = now
        next = [...items.slice(index + 1), ...items.slice(0, index + 1)].find(item =>
          item.querySelector('.ws-tree-name')?.textContent?.toLocaleLowerCase().startsWith(typeAhead))
      }
    }
    event.preventDefault()
    event.stopPropagation()
    next?.focus({ preventScroll: true })
    next?.scrollIntoView({ block: 'nearest' })
  })

  return { update, reset: () => { last = '' } }
}
