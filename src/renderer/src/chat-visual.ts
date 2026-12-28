import { controlIcon } from './control-icon'
import { parseChatVisual, type ChartVisual, type DiagramVisual, type PollVisual, type VisualNode } from '../../shared/chatVisual'

const numberFormat = new Intl.NumberFormat('ru', { maximumSignificantDigits: 6 })
const scientificFormat = new Intl.NumberFormat('ru', { notation: 'scientific', maximumSignificantDigits: 6 })

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag)
  item.className = className
  if (text !== undefined) item.textContent = text
  return item
}

function renderDiagram(visual: DiagramVisual): HTMLElement {
  const root = element('div', 'chat-visual-diagram')
  const flow = element('div', 'chat-visual-flow')
  const detail = element('div', 'chat-visual-detail')
  detail.ariaLive = 'polite'
  const buttons: { button: HTMLButtonElement; node: VisualNode }[] = []
  const nodes = new Map(visual.nodes.map(node => [node.id, node]))
  const destinations = new Set(visual.edges.map(([, to]) => to))
  const outgoing = new Map(visual.edges)
  const start = visual.nodes.find(node => !destinations.has(node.id))
  const chain: VisualNode[] = []
  if (visual.edges.length === visual.nodes.length - 1 &&
      outgoing.size === visual.edges.length && destinations.size === visual.edges.length) {
    let node = start
    while (node && chain.length < visual.nodes.length) {
      chain.push(node)
      node = nodes.get(outgoing.get(node.id) ?? '')
    }
  }
  const linear = chain.length === visual.nodes.length
  const select = (node: VisualNode): void => {
    for (const entry of buttons) entry.button.ariaPressed = String(entry.node.id === node.id)
    const title = element('strong', '', node.label)
    const text = node.detail ? element('p', '', node.detail) : undefined
    detail.replaceChildren(...(text ? [title, text] : [title]))
    if (!linear) {
      const from = visual.edges.filter(([, to]) => to === node.id).map(([id]) => nodes.get(id)!.label)
      const to = visual.edges.filter(([source]) => source === node.id).map(([, id]) => nodes.get(id)!.label)
      const relation = (labels: string[], direction: 'arrow-left' | 'arrow-right'): void => {
        if (!labels.length) return
        const line = element('p', 'chat-visual-relations')
        line.append(controlIcon(direction), ' ', labels.join(', '))
        detail.append(line)
      }
      relation(from, 'arrow-left')
      relation(to, 'arrow-right')
    }
  }
  const nodeButton = (node: VisualNode): HTMLButtonElement => {
    const button = element('button', 'chat-visual-node', node.label)
    button.type = 'button'
    button.ariaPressed = 'false'
    button.addEventListener('click', () => select(node))
    buttons.push({ button, node })
    return button
  }
  for (const [index, node] of (linear ? chain : visual.nodes).entries()) {
    if (linear && index > 0) {
      const arrow = element('span', 'chat-visual-arrow')
      arrow.append(controlIcon('arrow-right'))
      arrow.ariaLabel = 'ведёт к'
      flow.append(arrow)
    }
    flow.append(nodeButton(node))
  }
  select(linear ? chain[0] : visual.nodes[0])
  root.append(flow, detail)
  return root
}

function renderChart(visual: ChartVisual): HTMLElement {
  const root = element('div', 'chat-visual-chart')
  const legend = element('div', 'chat-visual-legend')
  legend.ariaLabel = 'Ряды данных'
  const plot = element('div', 'chat-visual-plot')
  const active = new Set(visual.series.map((_, index) => index))
  const values = visual.series.flatMap(row => row.values)
  const displayValue = (value: number): string => {
    const magnitude = Math.abs(value)
    const formatter = magnitude >= 1e9 || (magnitude > 0 && magnitude < 0.0001) ? scientificFormat : numberFormat
    return formatter.format(value) + (visual.unit ? ` ${visual.unit}` : '')
  }
  const maxMagnitude = Math.max(...values.map(Math.abs)) || 1
  const min = Math.min(0, ...values.map(value => value / maxMagnitude))
  const max = Math.max(0, ...values.map(value => value / maxMagnitude))
  const range = max - min || 1
  const zero = -min / range * 100
  const groups: HTMLElement[] = []

  visual.labels.forEach((label, category) => {
    const group = element('div', 'chat-visual-group')
    group.append(element('div', 'chat-visual-category', label))
    visual.series.forEach((series, index) => {
      const value = series.values[category]
      const display = displayValue(value)
      const row = element('div', 'chat-visual-bar-row')
      row.dataset.series = String(index)
      row.title = `${label} · ${series.label} · ${display}`
      row.setAttribute('role', 'img')
      row.ariaLabel = row.title
      const track = element('div', 'chat-visual-bar-track')
      track.ariaHidden = 'true'
      const bar = element('span', 'chat-visual-bar')
      const width = Math.abs(value / maxMagnitude) / range * 100
      track.style.setProperty('--visual-zero', `${zero}%`)
      bar.style.insetInlineStart = `${value < 0 ? zero - width : zero}%`
      bar.style.inlineSize = `${width}%`
      bar.style.transformOrigin = value < 0 ? 'right' : 'left'
      bar.style.setProperty('--bar-delay', `${Math.min(category * 46 + index * 24, 200)}ms`)
      track.append(bar)
      row.append(track, element('span', 'chat-visual-value', display))
      group.append(row)
    })
    groups.push(group)
    plot.append(group)
  })

  const toggles = visual.series.map((series, index) => {
    const button = element('button', 'chat-visual-series', series.label)
    button.type = 'button'
    button.dataset.series = String(index)
    button.ariaPressed = 'true'
    button.addEventListener('click', () => {
      if (active.has(index)) {
        if (active.size === 1) return
        active.delete(index)
      } else {
        active.add(index)
      }
      for (const [id, toggle] of toggles.entries()) {
        toggle.ariaPressed = String(active.has(id))
        toggle.ariaDisabled = String(active.size === 1 && active.has(id))
      }
      for (const group of groups) {
        for (const row of group.querySelectorAll<HTMLElement>('.chat-visual-bar-row')) {
          row.hidden = !active.has(Number(row.dataset.series))
        }
      }
    })
    return button
  })
  if (toggles.length > 1) {
    legend.append(...toggles)
    root.append(legend)
  }
  root.append(plot)
  return root
}

function renderPoll(host: HTMLElement, visual: PollVisual): HTMLFormElement {
  const form = element('form', 'chat-visual-poll')
  const choices = element('fieldset', 'chat-poll-choices')
  choices.ariaLabel = visual.title
  const footer = element('div', 'chat-poll-footer')
  const status = element('span', 'chat-poll-status')
  status.setAttribute('role', 'status')
  const action = element('button', 'chat-poll-action')
  action.type = 'submit'
  const saved = Number(host.dataset.vote)
  let editing = !Number.isInteger(saved) || saved < 0 || saved >= visual.options.length
  const inputs = visual.options.map((option, index) => {
    const row = element('label', 'chat-poll-option')
    const input = document.createElement('input')
    input.type = 'radio'
    input.name = 'poll'
    input.value = String(index)
    input.checked = !editing && index === saved
    row.append(input, element('span', '', option))
    choices.append(row)
    return input
  })
  const sync = (): void => {
    form.toggleAttribute('data-voted', !editing)
    choices.disabled = !editing
    action.disabled = editing && !inputs.some(input => input.checked)
    action.textContent = editing ? 'Голосовать' : 'Изменить ответ'
    status.textContent = editing ? '' : 'Голос сохранён'
  }
  form.addEventListener('change', sync)
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (editing) {
      const selected = inputs.find(input => input.checked)
      if (!selected) return
      host.dataset.vote = selected.value
      host.dispatchEvent(new Event('chat-poll-vote', { bubbles: true }))
    }
    editing = !editing
    sync()
    if (editing) inputs.find(input => input.checked)?.focus({ preventScroll: true })
  })
  sync()
  footer.append(status, action)
  form.append(choices, footer)
  return form
}

class ChatVisualElement extends HTMLElement {
  connectedCallback(): void {
    if (this.childElementCount) return
    const visual = parseChatVisual(this.dataset.spec ?? '')
    if (!visual) return
    const header = element('header', 'chat-visual-header')
    const iconName = visual.type === 'diagram' ? 'icon-branch' : visual.type === 'chart' ? 'icon-chart' : 'icon-plan'
    const icon = element('span', `chat-visual-icon pack-icon ${iconName}`)
    icon.ariaHidden = 'true'
    const iconTile = element('span', 'chat-visual-icon-tile')
    iconTile.append(icon)
    header.append(iconTile, element('h3', 'chat-visual-title', visual.title))
    const body = visual.type === 'diagram' ? renderDiagram(visual)
      : visual.type === 'chart' ? renderChart(visual)
      : renderPoll(this, visual)
    this.append(header, body)
  }
}

customElements.define('zipply-visual', ChatVisualElement)
