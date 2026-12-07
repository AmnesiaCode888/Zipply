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
          for (const card of panel.querySelectorAll<HTMLElement>('.settings-card')) {
            delete card.dataset.searchHidden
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

      for (const card of panel.querySelectorAll<HTMLElement>('.settings-card')) {
        if (card.hidden) {
          delete card.dataset.searchHidden
          continue
        }
        const cardTitle = (card.querySelector('.settings-card-title')?.textContent || '').toLowerCase()
        const rows = [...card.querySelectorAll<HTMLElement>('.settings-row')]
        let cardMatches = 0

        if (rows.length > 0) {
          for (const row of rows) {
            if (row.hidden) {
              delete row.dataset.searchHidden
              continue
            }
            const text = (row.textContent || '').toLowerCase()
            const matched = text.includes(query) || cardTitle.includes(query) || panelLabelText.includes(query)
            if (matched) {
              delete row.dataset.searchHidden
              cardMatches++
            } else {
              row.dataset.searchHidden = 'true'
            }
          }
        } else {
          const text = (card.textContent || '').toLowerCase()
          if (text.includes(query) || cardTitle.includes(query) || panelLabelText.includes(query)) {
            cardMatches = 1
          }
        }

        if (cardMatches > 0) {
          delete card.dataset.searchHidden
          panelMatches += cardMatches
        } else {
          card.dataset.searchHidden = 'true'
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
