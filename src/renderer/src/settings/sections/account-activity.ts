import type { UsageHistory, UsageHistoryDay } from '../../../../shared/auth'

const fullDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })
const shortDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' })
const weekday = new Intl.DateTimeFormat('ru-RU', { weekday: 'short' })
const formatter = new Intl.NumberFormat('ru-RU')
const pageSize = 28

function dayKey(date: Date): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

function shift(date: Date, days: number): Date {
  // History is keyed by local calendar day. A DST boundary need not be 24 hours.
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

function asCount(value?: number): number | null {
  return value != null && Number.isSafeInteger(value) && value >= 0 ? value : null
}

// A missing day is not an idle day. Local chat creation dates and billed units
// are not interchangeable with request counts or tokens from the history API.
function readDay(date: Date, raw?: UsageHistoryDay) {
  const requests = asCount(raw?.requests)
  const missing = asCount(raw?.missing) ?? 0
  const tokens = missing && (requests == null || missing >= requests) ? null : asCount(raw?.tokens)
  return { date, requests, tokens, partial: missing > 0 }
}

type Day = ReturnType<typeof readDay>

function metric(el: HTMLElement, days: Day[], field: 'requests' | 'tokens'): void {
  let total = 0
  let available = 0
  let partial = false
  for (const day of days) {
    const value = day[field]
    if (value == null) continue
    available++
    total += value
    if (field === 'tokens' && day.partial) partial = true
  }
  el.textContent = available ? formatter.format(total) : 'Нет данных'
  el.toggleAttribute('data-empty', !available)
  if (available && (partial || available < days.length)) {
    const note = document.createElement('small')
    note.textContent = 'Частично'
    el.append(note)
  }
}

export function mountAccountActivity(panel: HTMLElement) {
  const range = panel.querySelector<HTMLSelectElement>('#settings-activity-range')!
  const grid = panel.querySelector<HTMLElement>('#settings-account-activity-grid')!
  const wrap = panel.querySelector<HTMLElement>('#settings-account-activity-wrap')!
  const get = (id: string) => wrap.querySelector<HTMLElement>('#activity-' + id)!
  const button = (id: string) => wrap.querySelector<HTMLButtonElement>('#activity-' + id)!
  const requests = wrap.querySelector<HTMLElement>('#settings-activity-count')!
  const tokens = wrap.querySelector<HTMLElement>('#settings-activity-tokens')!
  const previous = button('back')
  const next = button('next')
  const earlier = button('earlier')
  const later = button('later')
  const total = button('total')
  const today = button('today')
  let records = new Map<string, UsageHistoryDay>()
  let days: Day[] = []
  let selected = 0
  const metrics = [...wrap.querySelectorAll<HTMLButtonElement>('[data-metric]')]
  let showPeriod = false
  let field: 'tokens' | 'requests' = 'tokens'

  const draw = (): void => {
    const day = days[selected]
    const latest = selected === days.length - 1
    const visible = showPeriod ? days : [day]
    get('date').textContent = showPeriod ? 'Итого' : (latest ? 'Сегодня, ' : '') + shortDate.format(day.date)
    get('date').title = showPeriod ? range.selectedOptions[0].text : fullDate.format(day.date)
    metric(requests, visible, 'requests')
    metric(tokens, visible, 'tokens')
    previous.disabled = !selected || showPeriod
    next.disabled = latest || showPeriod
    today.hidden = latest && !showPeriod
    total.textContent = showPeriod ? 'К дате' : 'Итого'
    total.title = showPeriod ? 'Показать выбранный день' : 'За весь период'
    for (const control of metrics) control.ariaPressed = String(control.dataset.metric === field)
    total.ariaPressed = String(showPeriod)

    const start = Math.floor(selected / pageSize) * pageSize
    const page = days.slice(start, start + pageSize)
    const singleWeek = days.length === 7
    wrap.toggleAttribute('data-week', singleWeek)
    get('window').hidden = days.length <= pageSize
    earlier.disabled = start === 0
    later.disabled = start + page.length === days.length
    get('interval').textContent = shortDate.format(page[0].date) + ' – ' + shortDate.format(page[page.length - 1].date)

    const caption = field === 'tokens' ? 'Токены' : 'Запросы'
    grid.ariaLabel = caption + ' по дням'
    grid.style.setProperty('--days', String(page.length))
    const largest = Math.max(1, ...page.map(day => day[field] ?? 0))
    const cells = page.map((day, i) => {
      const { date } = day
      const value = day[field]
      const cell = document.createElement('button')
      cell.type = 'button'
      cell.dataset.date = dayKey(date)
      const description = value == null ? 'Нет данных' : formatter.format(value) +
        (field === 'tokens' && day.partial ? ' (частично)' : '')
      cell.title = fullDate.format(date) + ' · ' + caption + ' ' + description
      cell.ariaLabel = cell.title
      cell.ariaPressed = String(!showPeriod && start + i === selected)
      if (start + i === days.length - 1) cell.setAttribute('aria-current', 'date')
      cell.tabIndex = start + i === selected ? 0 : -1
      if (value == null) cell.dataset.unknown = ''
      if (field === 'tokens' && day.partial) cell.dataset.partial = ''
      const bar = document.createElement('span')
      bar.className = 'activity-bar'
      bar.style.setProperty('--value', (100 * (value ?? 0) / largest) + '%')
      const label = document.createElement('span')
      label.className = 'activity-tick'
      label.ariaHidden = 'true'
      if (singleWeek) label.textContent = weekday.format(date)
      else if (i % 7 === 0 || i === page.length - 1) label.textContent = String(date.getDate())
      cell.append(bar, label)
      cell.addEventListener('click', () => select(start + i))
      return cell
    })
    const focused = grid.contains(document.activeElement)
    grid.replaceChildren(...cells)
    if (focused) cells[selected - start].focus({ preventScroll: true })
  }

  function select(index: number): void {
    selected = Math.max(0, Math.min(index, days.length - 1))
    showPeriod = false
    draw()
  }

  function refresh(): void {
    const length = Number(range.value)
    const now = new Date()
    const saved = selected < days.length - 1 ? days[selected].date.getTime() : null
    days = Array.from({ length }, (_, i) => {
      const date = shift(now, i - length + 1)
      return readDay(date, records.get(dayKey(date)))
    })
    selected = days.findIndex(day => day.date.getTime() === saved)
    if (selected < 0) selected = length - 1
    draw()
  }

  for (const control of metrics) {
    control.addEventListener('click', () => {
      field = control.dataset.metric === 'requests' ? 'requests' : 'tokens'
      draw()
    })
  }
  previous.addEventListener('click', () => select(selected - 1))
  next.addEventListener('click', () => select(selected + 1))
  earlier.addEventListener('click', () => select(selected - pageSize))
  later.addEventListener('click', () => select(selected + pageSize))
  today.addEventListener('click', () => select(days.length - 1))
  total.addEventListener('click', () => {
    showPeriod = !showPeriod
    draw()
  })
  grid.addEventListener('keydown', event => {
    const keys: Record<string, number> = {
      ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7,
      Home: -selected, End: days.length - 1 - selected, PageUp: -pageSize, PageDown: pageSize
    }
    if (!Object.hasOwn(keys, event.key)) return
    event.preventDefault()
    select(selected + keys[event.key])
  })
  range.addEventListener('change', refresh)

  return (history?: UsageHistory | null): void => {
    records = new Map()
    for (const day of history?.days ?? []) {
      if (typeof day?.date === 'string') records.set(day.date.slice(0, 10), day)
    }
    refresh()
  }
}
