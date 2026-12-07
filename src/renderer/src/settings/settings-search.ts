export interface SettingsSearchOptions {
  input: HTMLInputElement | null
  clearButton: HTMLButtonElement | null
  panels: HTMLElement[]
  emptyState: HTMLElement | null
  heading: HTMLElement | null
  onSearchLabel?: (label: string) => void
  subtitle: HTMLElement | null
  onRestoreTab: () => void
}

export interface SettingsSearchHandle {
  clear(): void
  isActive(): boolean
}

export function bindSettingsSearch(options: SettingsSearchOptions): SettingsSearchHandle {
  const { input, clearButton, panels, emptyState, heading, onSearchLabel, subtitle, onRestoreTab } = options
  if (!input) {
    return {
      clear: () => {},
      isActive: () => false
    }
  }

  let active = false

  const applyFilter = (): void => {
    const query = input.value.trim().toLowerCase()
    if (clearButton) clearButton.hidden = query.length === 0

    if (!query) {
      if (active) {
        active = false
        for (const panel of panels) {
          delete panel.dataset.searchHidden
          const label = panel.querySelector<HTMLElement>('.settings-panel-section-label')
          if (label) label.hidden = true
          for (const block of panel.querySelectorAll<HTMLElement>('.settings-card, [data-search-block]')) {
            delete block.dataset.searchHidden
          }
          for (const row of panel.querySelectorAll<HTMLElement>('.settings-row')) {
            delete row.dataset.searchHidden
          }
        }
        if (emptyState) emptyState.hidden = true
        onRestoreTab()
      }
      return
    }

    active = true
    let totalMatches = 0

    for (const panel of panels) {
      panel.hidden = false
      panel.inert = false
      const label = panel.querySelector<HTMLElement>('.settings-panel-section-label')
      const panelLabelText = (panel.dataset.panelLabel || '').toLowerCase()
      let panelMatches = 0

      for (const block of panel.querySelectorAll<HTMLElement>('.settings-card, [data-search-block]')) {
        if (block.hidden) {
          delete block.dataset.searchHidden
          continue
        }
        const blockTitle = (block.querySelector('.settings-card-title')?.textContent || '').toLowerCase()
        const rows = [...block.querySelectorAll<HTMLElement>('.settings-row')]
        let blockMatches = 0

        if (rows.length > 0) {
          for (const row of rows) {
            if (row.hidden) {
              delete row.dataset.searchHidden
              continue
            }
            const text = (row.textContent || '').toLowerCase()
            const matched = text.includes(query) || blockTitle.includes(query) || panelLabelText.includes(query)
            if (matched) {
              delete row.dataset.searchHidden
              blockMatches++
            } else {
              row.dataset.searchHidden = 'true'
            }
          }
        } else {
          const text = (block.textContent || '').toLowerCase()
          if (text.includes(query) || blockTitle.includes(query) || panelLabelText.includes(query)) {
            blockMatches = 1
          }
        }

        if (blockMatches > 0) {
          delete block.dataset.searchHidden
          panelMatches += blockMatches
        } else {
          block.dataset.searchHidden = 'true'
        }
      }

      if (panelMatches > 0) {
        delete panel.dataset.searchHidden
        if (label) label.hidden = false
        totalMatches += panelMatches
      } else {
        panel.dataset.searchHidden = 'true'
        if (label) label.hidden = true
      }
    }

    if (emptyState) emptyState.hidden = totalMatches > 0
    if (heading) heading.textContent = 'Поиск по настройкам'
    onSearchLabel?.('Поиск')
    if (subtitle) {
      subtitle.textContent =
        totalMatches > 0 ? `Найдено параметров: ${totalMatches}` : `По запросу «${input.value.trim()}» ничего не найдено`
    }
  }

  input.addEventListener('input', applyFilter)
  clearButton?.addEventListener('click', () => {
    input.value = ''
    applyFilter()
    input.focus()
  })

  return {
    clear: () => {
      if (!input.value) return
      input.value = ''
      applyFilter()
    },
    isActive: () => active
  }
}
