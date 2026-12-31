/** White glyphs on solid settings tiles. Geometry uses a 24-unit grid. */
const ns = 'http://www.w3.org/2000/svg'
function shape(tag: string, attrs: Record<string, string | number>) {
  const node = document.createElementNS(ns, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  return node
}
const path = (d: string, width = 2) => shape('path', { d, 'stroke-width': width })
const solid = (d: string) => shape('path', { d, fill: 'currentColor', stroke: 'none' })
const circle = (r: number, width = 1.9) => shape('circle', { cx: 12, cy: 12, r, 'stroke-width': width })
const radial = (count: number, increment: number, draw: (index: number) => Element) =>
  Array.from({ length: count }, (_, index) => {
    const node = draw(index)
    node.setAttribute('transform', 'rotate(' + increment * index + ' 12 12)')
    return node
  })

const draws: Record<string, () => Element[]> = {
  account: () => [circle(7.85), solid('M6.3 17.2C6.5 12.6 17.5 12.6 17.7 17.2Q12 22.3 6.3 17.2M12 6.3a3 3.2 0 1 1 0 6.4 3 3.2 0 0 1 0-6.4')],
  general: () => [circle(5.1, 4), ...radial(8, 45, () => path('M12 5.2V4.4', 2.9))],
  themes: () => [circle(7.5), solid('M12 4.5a7.5 7.5 0 0 0 0 15z')],
  providers: () => [
    solid('M9.6 6.1Q10.4 3.2 11.2 6.1C12.2 10.4 13.5 11.5 17.4 12.4Q20.2 13.2 17.4 14C13.5 15 12.2 16.1 11.2 20.3Q10.4 23 9.6 20.3C8.6 16.1 7.4 15 3.4 14Q.7 13.2 3.4 12.4C7.4 11.5 8.6 10.4 9.6 6.1Z'),
    solid('M17.4 2.9Q17.9 1.6 18.4 2.9Q19 5.1 21 5.7Q22.4 6.2 21 6.7Q19 7.3 18.4 9.5Q17.9 10.8 17.4 9.5Q16.8 7.3 14.8 6.7Q13.4 6.2 14.8 5.7Q16.8 5.1 17.4 2.9Z')
  ],
  voice: () => [path('M4.6 10.4v3.2M8.3 7.8v8.4M12 4.6v14.8M15.7 8.7v6.6M19.4 10.3v3.4', 2.2)],
  agent: () => [path('M4.6 13.2C7.2 4.1 16.8 4.1 19.4 13.2', 2.5),
    solid('M9.25 14.4a1.8 1.55 0 1 1 0 3.1 1.8 1.55 0 1 1 0-3.1m5.5 0a1.8 1.55 0 1 1 0 3.1 1.8 1.55 0 1 1 0-3.1')],
  terminal: () => [path('m5 7 5.3 5L5 17m7 .1h6.5', 2.3)],
  telegram: () => [solid('M19.6 6.1 17.3 18q-.2 1.5-1.6.7l-4.9-3.6q-.9-.7.1-1.5l5.1-4.7q.5-.6-.3-.3l-7 4.4q-.6.4-1.3.2l-3.5-1.1q-1.3-.5.3-1.2L18 5.5q1.9-.9 1.6.6Z')],
  data: () => [shape('rect', { x: 4, y: 5.3, width: 16, height: 11.6, rx: 1.95 }),
    path('M8.8 19.5h6.4M12 17v2', 1.9)]
}

export function mountSettingsIcons(tabs: HTMLElement): void {
  for (const tab of tabs.querySelectorAll<HTMLElement>('[data-panel]')) {
    const draw = draws[tab.dataset.panel ?? '']
    if (!draw) continue
    const tile = document.createElement('span')
    tile.className = 'settings-glyph'
    tile.ariaHidden = 'true'
    const svg = shape('svg', {
      viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round'
    })
    svg.append(...draw())
    tile.append(svg)
    tab.querySelector('.ui-icon')?.replaceWith(tile)
  }
}
