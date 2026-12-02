export interface VisualNode {
  id: string
  label: string
  detail?: string
}

export interface DiagramVisual {
  type: 'diagram'
  title: string
  nodes: VisualNode[]
  edges: [string, string][]
}

export interface ChartVisual {
  type: 'chart'
  title: string
  labels: string[]
  series: { label: string; values: number[] }[]
  unit?: string
}

export interface PollVisual {
  type: 'poll'
  title: string
  options: string[]
}

export type ChatVisual = DiagramVisual | ChartVisual | PollVisual

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function label(value: unknown, max = 96): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= max
}

export function parseChatVisual(source: string): ChatVisual | undefined {
  if (source.length > 12_000) return
  let value: unknown
  try {
    value = JSON.parse(source)
  } catch {
    return
  }
  if (!record(value) || !label(value.title)) return

  if (value.type === 'poll') {
    if (!Array.isArray(value.options) || value.options.length < 2 || value.options.length > 8 ||
        !value.options.every(option => label(option, 160))) return
    const options = value.options.map(option => option.trim())
    if (new Set(options).size !== options.length) return
    return { type: 'poll', title: value.title, options }
  }

  if (value.type === 'diagram') {
    if (!Array.isArray(value.nodes) || value.nodes.length < 1 || value.nodes.length > 12 ||
        !Array.isArray(value.edges) || value.edges.length > 20) return
    const ids = new Set<string>()
    const nodes: VisualNode[] = []
    for (const node of value.nodes) {
      if (!record(node) || !label(node.id, 32) || ids.has(node.id) || !label(node.label) ||
          (node.detail !== undefined && !label(node.detail, 400))) return
      ids.add(node.id)
      nodes.push({ id: node.id, label: node.label, detail: node.detail })
    }
    const edges: DiagramVisual['edges'] = []
    for (const edge of value.edges) {
      if (!Array.isArray(edge) || edge.length !== 2 || !ids.has(edge[0]) || !ids.has(edge[1])) return
      edges.push([edge[0], edge[1]])
    }
    return { type: 'diagram', title: value.title, nodes, edges }
  }

  if (value.type === 'chart') {
    if (!Array.isArray(value.labels) || value.labels.length < 1 || value.labels.length > 16 ||
        !value.labels.every(item => label(item)) || !Array.isArray(value.series) ||
        value.series.length < 1 || value.series.length > 4 ||
        (value.unit !== undefined && !label(value.unit, 24))) return
    const series: ChartVisual['series'] = []
    for (const row of value.series) {
      if (!record(row) || !label(row.label) || !Array.isArray(row.values) ||
          row.values.length !== value.labels.length || !row.values.every(Number.isFinite)) return
      series.push({ label: row.label, values: row.values })
    }
    return { type: 'chart', title: value.title, labels: value.labels, series, unit: value.unit }
  }
  return undefined
}
