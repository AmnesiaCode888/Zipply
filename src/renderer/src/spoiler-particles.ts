const particleObserver = new ResizeObserver(entries => {
  for (const { target, contentRect } of entries) {
    if (target instanceof SpoilerParticles) target.draw(contentRect.width, contentRect.height)
  }
})

let nextSeed = 2027
const particleStyles = new CSSStyleSheet()
particleStyles.replaceSync(`
  canvas[part='far'] { animation: var(--spoiler-far-motion, none); }
  canvas[part='near'] { animation: var(--spoiler-near-motion, none); }
  @keyframes md-particle-drift {
    from { transform: translate(-4px, 2px); opacity: 0.6; }
    to { transform: translate(4px, -2px); opacity: 1; }
  }
`)

class SpoilerParticles extends HTMLElement {
  private readonly layers = ['far', 'near'].map(part => {
    const canvas = document.createElement('canvas')
    canvas.part.add(part)
    return canvas
  })
  private readonly seed = nextSeed++

  constructor() {
    super()
    const shadow = this.attachShadow({ mode: 'open' })
    shadow.adoptedStyleSheets = [particleStyles]
    shadow.append(...this.layers)
  }

  connectedCallback(): void {
    particleObserver.observe(this)
  }

  disconnectedCallback(): void {
    particleObserver.unobserve(this)
  }

  draw(width: number, height: number): void {
    if (width <= 0 || height <= 0) return
    const scale = Math.min(devicePixelRatio, 2, 1920 / Math.max(width, height))
    let seed = this.seed
    const random = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const count = Math.min(550, Math.ceil(width * height / 54))

    for (const canvas of this.layers) {
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      const context = canvas.getContext('2d')
      if (!context) continue
      context.setTransform(scale, 0, 0, scale, 0, 0)
      for (let index = 0; index < count; index++) {
        const x = 2 + random() * Math.max(0, width - 4)
        const y = 2 + random() * Math.max(0, height - 4)
        const radius = 0.35 + random() * 0.65
        context.globalAlpha = 0.18 + random() * 0.68
        context.fillStyle = index % 7 === 0 ? '#89adcd' : '#ced9e4'
        context.beginPath()
        context.arc(x, y, radius, 0, Math.PI * 2)
        context.fill()
      }
    }
  }
}

customElements.define('zipply-spoiler-particles', SpoilerParticles)
