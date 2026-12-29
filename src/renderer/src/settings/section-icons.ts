/** Drawn on a 24-unit grid for a 19px dark settings tile. These are local,
 * static glyphs, independent of the larger monochrome toolbar icon set. */
const ns = 'http://www.w3.org/2000/svg'
function shape(tag: string, attrs: Record<string, string | number>) {
  const node = document.createElementNS(ns, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  return node
}
const path = (d: string, width = 1.7) => shape('path', { d, 'stroke-width': width })
const solid = (d: string) => shape('path', { d, fill: 'currentColor', stroke: 'none' })
const circle = (r: number, width = 1.7) => shape('circle', { cx: 12, cy: 12, r, 'stroke-width': width })
const radial = (count: number, increment: number, draw: (index: number) => Element) =>
  Array.from({ length: count }, (_, index) => {
    const node = draw(index)
    node.setAttribute('transform', 'rotate(' + increment * index + ' 12 12)')
    return node
  })

const draws: Record<string, () => Element[]> = {
  account: () => [circle(7.85), solid('M6.3 17.2C6.5 12.6 17.5 12.6 17.7 17.2Q12 22.3 6.3 17.2M12 6.3a3 3.2 0 1 1 0 6.4 3 3.2 0 0 1 0-6.4')],
  general: () => [circle(7.15, 2.15), ...radial(16, 22.5, () => path('M12 3.7V2.95', 1.25)),
    ...radial(3, 120, () => path('M12 10.45V5.8', 1.3)), circle(1.7, 1.35)],
  themes: () => [circle(7.6, 1.85), solid('M12 3.8A8.2 8.2 0 0 0 12 20.2V15.55A3.55 3.55 0 0 1 12 8.45ZM12 8.45A3.55 3.55 0 0 1 12 15.55Z')],
  providers: () => radial(4, 45, index => shape('ellipse', {
    cx: 12, cy: 12, rx: 4, ry: 8.1, 'stroke-width': 1.47, stroke: ['#ff9055','#fb5b8b','#c47af5','#40c9eb'][index]
  })),
  voice: () => [path('M4 10.75v2.5M7.2 7.9v8.2M10.4 4.65v14.7M13.6 8.8v6.4M16.8 6.4v11.2M20 10.5v3', 1.95)],
  agent: () => [path('M4.6 13.2C7.2 4.1 16.8 4.1 19.4 13.2', 2.5),
    solid('M9.25 14.4a1.8 1.55 0 1 1 0 3.1 1.8 1.55 0 1 1 0-3.1m5.5 0a1.8 1.55 0 1 1 0 3.1 1.8 1.55 0 1 1 0-3.1')],
  terminal: () => [shape('rect', { x: 3.85, y: 5.25, width: 16.3, height: 13.5, rx: 2.4, stroke: '#b6b7bc', 'stroke-width': 1.5 }),
    path('m7.2 9.3 3.2 2.7-3.2 2.7m5.1.25h4.2', 1.65)],
  telegram: () => [solid('M19.6 6.1 17.3 18q-.2 1.5-1.6.7l-4.9-3.6q-.9-.7.1-1.5l5.1-4.7q.5-.6-.3-.3l-7 4.4q-.6.4-1.3.2l-3.5-1.1q-1.3-.5.3-1.2L18 5.5q1.9-.9 1.6.6Z')],
  data: () => [shape('rect', { x: 4, y: 5.3, width: 16, height: 11.6, rx: 1.95 }),
    path('M8.8 19.5h6.4M12 17v2M4.8 14.2h14.4', 1.55)]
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
    tab.prepend(tile)
  }
}
