import { bindSettingList } from './dropdown'

export type SettingsStatusState = 'neutral' | 'success' | 'error'

export interface SelectOptionItem {
  value: string
  label: string
  group?: string
  badge?: string
  title?: string
  disabled?: boolean
}

export interface CustomSelectHandle {
  getValue(): string
  setValue(value: string): void
  setOptions(items: readonly SelectOptionItem[], selectedValue?: string): void
}

export function selectSegment(group: HTMLElement | null, value: string): void {
  if (!group) return
  for (const button of group.querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
    button.setAttribute('aria-checked', String(button.dataset.value === value))
    button.tabIndex = button.dataset.value === value ? 0 : -1
  }
}

export function bindSegmentGroup(group: HTMLElement | null, onSelect: (value: string) => void): void {
  if (!group) return
  const radios = (): HTMLButtonElement[] => [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .filter(button => !button.disabled && !button.hidden && button.ariaDisabled !== 'true')
  group.addEventListener('keydown', event => {
    const buttons = radios()
    const index = buttons.indexOf(event.target as HTMLButtonElement)
    if (index < 0 || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : ['ArrowRight','ArrowDown'].includes(event.key) ? (index + 1) % buttons.length
        : ['ArrowLeft','ArrowUp'].includes(event.key) ? (index + buttons.length - 1) % buttons.length : -1
    if (to < 0) return
    event.preventDefault()
    buttons[to].focus()
    buttons[to].click()
  })
  group.addEventListener('click', event => {
    const target = (event.target as Element | null)?.closest<HTMLButtonElement>('[role="radio"]')
    const value = target?.dataset.value
    if (!target || target.disabled || target.getAttribute('aria-disabled') === 'true' || !value || !group.contains(target)) return
    onSelect(value)
  })
}

const openDropdownMenus = new Set<() => void>()

export function closeAllSettingsDropdowns(): void {
  for (const close of [...openDropdownMenus]) close()
}

export function bindCustomSelect(
  root: HTMLElement | null,
  onChange: (value: string) => void,
  onOpenChange?: (open: boolean) => void
): CustomSelectHandle | null {
  if (!root) return null
  const trigger = root.querySelector<HTMLButtonElement>('.zipply-select-trigger')
  const valueEl = root.querySelector<HTMLElement>('.zipply-select-value')
  const menu = root.querySelector<HTMLElement>('.zipply-dropdown-menu')
  if (!trigger || !valueEl || !menu) return null

  const close = (): void => {
    if (menu.hidden) return
    list.hide()
    menu.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    openDropdownMenus.delete(close)
    onOpenChange?.(false)
  }

  const list = bindSettingList(root, trigger, menu, close)
  const open = (start?: 'first' | 'last'): void => {
    closeAllSettingsDropdowns()
    menu.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
    openDropdownMenus.add(close)
    onOpenChange?.(true)
    list.show(start)
  }

  const syncSelection = (value: string): void => {
    root.dataset.value = value
    let matchedLabel = ''
    for (const opt of menu.querySelectorAll<HTMLButtonElement>('[role="option"]')) {
      const locked = opt.dataset.locked === 'true' || opt.getAttribute('aria-disabled') === 'true'
      const selected = !locked && opt.dataset.value === value
      opt.setAttribute('aria-selected', String(selected))
      if (selected) {
        matchedLabel =
          opt.querySelector('.zipply-dropdown-option-label')?.textContent?.trim() ||
          opt.textContent?.trim() ||
          ''
      }
    }
    valueEl.textContent = matchedLabel || value
  }

  const setOptions = (items: readonly SelectOptionItem[], selectedValue?: string): void => {
    let lastGroup = ''
    const nodes: HTMLElement[] = []
    for (const item of items) {
      if (item.group && item.group !== lastGroup) {
        lastGroup = item.group
        const groupEl = document.createElement('div')
        groupEl.className = 'zipply-dropdown-group'
        groupEl.setAttribute('role', 'presentation')
        groupEl.textContent = item.group
        nodes.push(groupEl)
      }
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'zipply-dropdown-option'
      btn.setAttribute('role', 'option')
      btn.dataset.value = item.value
      btn.tabIndex = -1
      if (item.disabled) {
        btn.dataset.locked = 'true'
        btn.setAttribute('aria-disabled', 'true')
      }
      if (item.title) btn.title = item.title
      if (item.badge) {
        const textSpan = document.createElement('span')
        textSpan.className = 'zipply-dropdown-option-label'
        textSpan.textContent = item.label
        const badgeSpan = document.createElement('span')
        badgeSpan.className = 'zipply-dropdown-badge'
        badgeSpan.textContent = item.badge
        btn.append(textSpan, badgeSpan)
      } else {
        btn.textContent = item.label
      }
      nodes.push(btn)
    }
    menu.replaceChildren(...nodes)
    syncSelection(selectedValue ?? root.dataset.value ?? items[0]?.value ?? '')
  }

  trigger.addEventListener('click', event => {
    event.stopPropagation()
    if (menu.hidden) open()
    else close()
  })

  menu.addEventListener('click', event => {
    const opt = (event.target as Element | null)?.closest<HTMLButtonElement>('[role="option"]')
    const val = opt?.dataset.value
    if (!opt || val === undefined || opt.dataset.locked === 'true' || opt.getAttribute('aria-disabled') === 'true') return
    syncSelection(val)
    close()
    trigger.focus({ preventScroll: true })
    onChange(val)
  })

  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (menu.hidden) open(event.key === 'ArrowDown' ? 'first' : event.key === 'ArrowUp' ? 'last' : undefined)
      return
    }
    if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  })

  syncSelection(root.dataset.value || '')

  return {
    getValue: () => root.dataset.value || '',
    setValue: (value: string) => syncSelection(value),
    setOptions
  }
}

export interface ModelComboboxOption {
  value: string
  label?: string
  badge?: string
  title?: string
  disabled?: boolean
}

export type ModelComboboxPreset = string | ModelComboboxOption

export interface ModelComboboxHandle {
  setPresets(nextPresets: readonly ModelComboboxPreset[]): void
}

export function bindModelCombobox(root: HTMLElement | null, presets: readonly ModelComboboxPreset[]): ModelComboboxHandle {
  let currentPresets = [...presets]
  if (!root) {
    return {
      setPresets(nextPresets: readonly ModelComboboxPreset[]) {
        currentPresets = [...nextPresets]
      }
    }
  }
  const input = root.querySelector<HTMLInputElement>('input')
  const toggle = root.querySelector<HTMLButtonElement>('.zipply-combobox-toggle')
  const menu = root.querySelector<HTMLElement>('.zipply-dropdown-menu')
  if (!input || !toggle || !menu) {
    return {
      setPresets(nextPresets: readonly ModelComboboxPreset[]) {
        currentPresets = [...nextPresets]
      }
    }
  }

  const renderMenu = (): void => {
    const current = input.value.trim()
    menu.replaceChildren(
      ...currentPresets.map(rawPreset => {
        const opt: ModelComboboxOption = typeof rawPreset === 'string' ? { value: rawPreset } : rawPreset
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'zipply-dropdown-option'
        btn.setAttribute('role', 'option')
        btn.dataset.value = opt.value
        btn.tabIndex = -1
        btn.setAttribute('aria-selected', String(!opt.disabled && opt.value === current))
        if (opt.disabled) {
          btn.dataset.locked = 'true'
          btn.setAttribute('aria-disabled', 'true')
        }
        if (opt.title) btn.title = opt.title
        if (opt.badge) {
          const textSpan = document.createElement('span')
          textSpan.className = 'zipply-dropdown-option-label'
          textSpan.textContent = opt.label || opt.value
          const badgeSpan = document.createElement('span')
          badgeSpan.className = 'zipply-dropdown-badge'
          badgeSpan.textContent = opt.badge
          btn.append(textSpan, badgeSpan)
        } else {
          btn.textContent = opt.label || opt.value
        }
        return btn
      })
    )
  }

  const close = (): void => {
    list.hide()
    menu.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
    openDropdownMenus.delete(close)
  }

  const list = bindSettingList(root, toggle, menu, close, input)
  const open = (start?: 'first' | 'last'): void => {
    closeAllSettingsDropdowns()
    renderMenu()
    menu.hidden = false
    toggle.setAttribute('aria-expanded', 'true')
    openDropdownMenus.add(close)
    list.show(start)
  }

  toggle.addEventListener('click', event => {
    event.stopPropagation()
    if (menu.hidden) open()
    else close()
  })

  input.addEventListener('keydown', event => {
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && menu.hidden) {
      event.preventDefault()
      open(event.key === 'ArrowDown' ? 'first' : 'last')
    } else if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  })

  menu.addEventListener('click', event => {
    const opt = (event.target as Element | null)?.closest<HTMLButtonElement>('[role="option"]')
    const val = opt?.dataset.value
    if (!opt || !val || opt.dataset.locked === 'true' || opt.getAttribute('aria-disabled') === 'true') return
    input.value = val
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    close()
    input.focus()
  })

  return {
    setPresets(nextPresets: readonly ModelComboboxPreset[]) {
      currentPresets = [...nextPresets]
      if (!menu.hidden) renderMenu()
    }
  }
}

export function hideSecrets(root: HTMLElement): void {
  for (const button of root.querySelectorAll<HTMLButtonElement>('.settings-secret-toggle[data-secret-for]')) {
    const input = root.querySelector<HTMLInputElement>('#' + CSS.escape(button.dataset.secretFor!))
    if (input) input.type = 'password'
    button.textContent = 'Показать'
    button.setAttribute('aria-pressed', 'false')
  }
}

export function bindSecretToggles(root: HTMLElement): void {
  hideSecrets(root)
  root.addEventListener('click', event => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('.settings-secret-toggle')
    const targetId = btn?.dataset.secretFor
    if (!btn || !targetId) return
    const input = root.querySelector<HTMLInputElement>(`#${CSS.escape(targetId)}`)
    if (!input) return
    const reveal = input.type === 'password'
    input.type = reveal ? 'text' : 'password'
    btn.textContent = reveal ? 'Скрыть' : 'Показать'
    btn.setAttribute('aria-pressed', String(reveal))
  })
}

export function bindConfirmButton(button: HTMLButtonElement | null, onConfirm: () => void | Promise<void>): void {
  if (!button) return
  const defaultLabel = button.textContent?.trim() || ''
  const confirmLabel = button.dataset.confirmLabel || 'Подтвердить'
  let timer: number | undefined

  const reset = (): void => {
    if (timer !== undefined) {
      window.clearTimeout(timer)
      timer = undefined
    }
    delete button.dataset.confirming
    button.textContent = defaultLabel
  }

  button.addEventListener('click', () => {
    if (button.disabled) return
    if (button.dataset.confirming === 'true') {
      reset()
      void onConfirm()
      return
    }
    button.dataset.confirming = 'true'
    button.textContent = confirmLabel
    timer = window.setTimeout(reset, 4000)
  })
}

export function initDropdownGlobalDismiss(root: HTMLElement): void {
  root.addEventListener('click', event => {
    const target = event.target as Element | null
    if (target?.closest('.zipply-select, .zipply-combobox')) return
    closeAllSettingsDropdowns()
  })
}
