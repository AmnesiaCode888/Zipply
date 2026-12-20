import { parseChatVisual, type ChatVisual } from '../../../shared/chatVisual'

type VisualType = ChatVisual['type']

const examples: Record<VisualType, string> = {
  diagram: '{"type":"diagram","title":"Путь","nodes":[{"id":"a","label":"Вход"},{"id":"b","label":"Выход"}],"edges":[["a","b"]]}',
  chart: '{"type":"chart","title":"Сравнение","labels":["До","После"],"series":[{"label":"Время","values":[120,75]}],"unit":"мс"}',
  poll: '{"type":"poll","title":"Какой вариант выбрать?","options":["Первый","Второй"]}'
}

export function visualPrompt(text: string, previous?: VisualType): string {
  if (/(?:без|не (?:показывай|добавляй|строй|рисуй)|without|no)\s+(?:график|диаграмм|визуализац|опрос|схем|charts?|diagrams?|polls?)/iu.test(text)) return ''
  const quantitativeDiagram = /(?:столбчат\p{L}*|линейн\p{L}*|сравнительн\p{L}*|кругов\p{L}*)\s+диаграмм\p{L}*|bar chart|line chart|pie chart/iu.test(text)
  const explicit: [VisualType, RegExp][] = [
    ['diagram', /(?:^|[^\p{L}])(?:диаграмм\p{L}*|diagrams?|flowcharts?|(?:покажи|нарисуй|набросай|сделай|составь|построй)\s+схем\p{L}*)(?!\p{L})/iu],
    ['chart', /(?:^|[^\p{L}])(?:график\p{L}*|гистограмм\p{L}*|чарт\p{L}*|charts?|plots?)(?!\p{L})/iu],
    ['poll', /(?:^|[^\p{L}])(?:опрос\p{L}*|голосовани\p{L}*|polls?|surveys?)(?!\p{L})/iu]
  ]
  const types = explicit.filter(([type, pattern]) => type === 'chart' && quantitativeDiagram ||
    (type !== 'diagram' || !quantitativeDiagram) && pattern.test(text)).map(([type]) => type)
  const wantsVisual = /(?:покажи|построй|сделай|создай|нарисуй|набросай|составь|проведи|выведи|визуализируй|добавь|нуж(?:на|ен)|\b(?:show|create|draw|render|make|plot|generate|visuali[sz]e)\b)/iu.test(text)
  if (!wantsVisual && !quantitativeDiagram && !/^(?:опрос|график|диаграмма|poll|chart|diagram)(?:\s|:|$)/iu.test(text.trim())) types.length = 0
  if (/опрос\p{L}*\s+(?:сервера|api|эндпоинта|датчика)|\bpoll\s+(?:server|api|endpoint)\b/iu.test(text)) {
    const poll = types.indexOf('poll')
    if (poll >= 0) types.splice(poll, 1)
  }
  if (!types.length && previous &&
      /(?:добавь|измени|поменяй|обнови|переделай|замени|update|change|add)\s+(?:его|её|это|it\b|.{0,24}(?:вариант|столбец|узел|ребро|option|node|series))/iu.test(text)) {
    types.push(previous)
  }
  if (!types.length && /(?:визуализируй|визуализац\p{L}*|visuali[sz]e)/iu.test(text)) types.push('diagram', 'chart')
  if (!types.length && /(?:^|[^\p{L}])(?:сравни|динамик\p{L}*|compare|trend)(?!\p{L})/iu.test(text) &&
      /(?:\d\s*(?:%|мс|сек|мин|руб|ms|kb|mb|gb|кб|мб|гб)|задержк|выручк|продаж|latency|revenue|sales)/iu.test(text) &&
      (text.match(/-?\d+(?:[.,]\d+)?/gu)?.length ?? 0) >= 2) types.push('chart')
  if (!types.length) return ''

  const notes = [
    'Include this zipply-visual block in the final answer using task data:',
    ...types.map(type => `\`\`\`zipply-visual\n${examples[type]}\n\`\`\``)
  ]
  if (types.includes('chart')) notes.push('Chart renders horizontal bars; each series.values length must equal labels length. Label synthetic demo numbers as examples.')
  if (types.includes('poll')) notes.push('Single-choice poll, 2-8 options.')
  return notes.join('\n')
}

function mapVisuals(text: string, transform: (visual: ChatVisual, original: string) => string): string {
  if (!text.includes('zipply-visual')) return text
  const lines = text.split('\n')
  const result: string[] = []
  let fence: { mark: string; visual: boolean; start: number } | undefined
  for (const [index, line] of lines.entries()) {
    const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/u.exec(line)
    if (!fence && match) {
      fence = { mark: match[1], visual: match[2].trim().toLowerCase() === 'zipply-visual', start: index }
    } else if (fence && match?.[1].startsWith(fence.mark) && !match[2].trim()) {
      if (fence.visual) {
        const visual = parseChatVisual(lines.slice(fence.start + 1, index).join('\n'))
        if (visual) {
          const original = lines.slice(fence.start, index + 1).join('\n')
          result.splice(result.length - (index - fence.start), index - fence.start, transform(visual, original))
          fence = undefined
          continue
        }
      }
      fence = undefined
    }
    result.push(line)
  }
  return result.join('\n')
}

export function latestVisualType(text: string): VisualType | undefined {
  let type: VisualType | undefined
  mapVisuals(text, (visual, original) => {
    type = visual.type
    return original
  })
  return type
}

export function compactVisualHistory(text: string): string {
  return mapVisuals(text, (visual, original) => {
    let summary: string
    if (visual.type === 'poll') {
      summary = `Опрос «${visual.title}»: ${JSON.stringify(visual.options)}`
    } else if (visual.type === 'chart') {
      const series = visual.series.map(row => `${JSON.stringify(row.label)}: ${JSON.stringify(row.values)}`)
      summary = [
        `График «${visual.title}»${visual.unit ? ` (${visual.unit})` : ''}`,
        `Категории: ${JSON.stringify(visual.labels)}`,
        ...series
      ].join('\n')
    } else {
      const nodes = visual.nodes.map(({ id, label, detail }) => detail ? [id, label, detail] : [id, label])
      summary = [
        `Схема «${visual.title}»`,
        `Узлы (id, подпись, пояснение): ${JSON.stringify(nodes)}`,
        ...(visual.edges.length ? [`Связи (от, к): ${JSON.stringify(visual.edges)}`] : [])
      ].join('\n')
    }
    return summary.length < original.length ? summary : original
  })
}
