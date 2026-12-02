export function lineWipe(height: number, lineHeight: number): Keyframe[] {
  const lines = Math.max(1, Math.round(height / lineHeight))
  const frames: Keyframe[] = []

  // Each step leaves earlier lines visible and wipes across the current line.
  for (let line = 0; line < lines; line++) {
    const start = line / lines
    const end = (line + 1) / lines
    const top = `${start * 100}%`
    const bottom = `${end * 100}%`
    const clip = (edge: string): string =>
      `polygon(0 0, 100% 0, 100% ${top}, ${edge} ${top}, ${edge} ${bottom}, 0 ${bottom})`

    frames.push({ offset: start, clipPath: clip('0%') }, { offset: end, clipPath: clip('100%') })
  }

  return frames
}
