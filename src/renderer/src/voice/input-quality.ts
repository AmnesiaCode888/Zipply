/** A level hint, not a measure of intelligibility or transcription confidence. */
export class InputQualityMonitor {
  private quietFrames = 0
  private loudFrames = 0
  private quiet = false

  reset(): void {
    this.quietFrames = 0
    this.loudFrames = 0
    this.quiet = false
  }

  push(rms: number, speech: boolean): boolean {
    if (!speech) return this.quiet
    if (rms < 0.008) {
      this.loudFrames = 0
      if (++this.quietFrames >= 4) this.quiet = true
    } else {
      this.quietFrames = 0
      if (++this.loudFrames >= 3) this.quiet = false
    }
    return this.quiet
  }
}
