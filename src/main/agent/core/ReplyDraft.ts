import { cleanProgress } from './PlanProgress'
import type { TurnMessages } from './TurnMessages'

/** One reversible stream. The provider may repeat the resume prefix, delivered
 * updates or both, and may switch to a tool call after the first delta. */
export class ReplyDraft {
  private comparing = false
  private held = false
  private proposed = false
  private content = ''
  private shown = ''

  constructor(
    private readonly prefix: string,
    private readonly reports: TurnMessages,
    private readonly emit: (delta: string) => void,
    private readonly discard: () => void
  ) {
    this.reset()
  }

  reset(): void {
    this.comparing = !!this.prefix || this.reports.hasReports
    this.held = false
    this.proposed = false
    this.content = ''
    this.shown = ''
  }

  get raw(): string { return this.content }
  get visible(): string { return this.shown }
  get partial(): string { return this.prefix + this.shown }
  get withheld(): boolean { return this.held }
  get hasProposal(): boolean { return this.proposed }

  propose(): void {
    this.proposed = true
    this.held = true
  }

  /** Only the matching prefix is buffered. On divergence the first genuine
   * delta includes every held character, preserving whitespace and Markdown. */
  project(text: string, streaming = false): string {
    if (this.prefix) {
      if (text.startsWith(this.prefix)) return text.slice(this.prefix.length)
      if (streaming && this.prefix.startsWith(text)) return ''
    }
    const visible = this.reports.visibleReply(text, streaming)
    if (!this.prefix) return visible
    if (streaming && this.prefix.startsWith(visible)) return ''
    return visible.startsWith(this.prefix) ? visible.slice(this.prefix.length) : visible
  }

  push(delta: string): void {
    if (!delta) return
    this.content += delta
    if (this.held) return
    // Catch redactions spanning a chunk boundary without re-scanning the
    // entire growing reply. A direct answer can still release the held tail.
    const tail = this.content.slice(-delta.length - 128)
    if (cleanProgress(tail) !== tail) {
      this.held = true
      return
    }
    if (this.comparing) {
      delta = this.project(this.content, true)
      if (!delta) return
      this.comparing = false
    }
    this.write(delta)
  }

  /** The terminal frame is authoritative, even if it replaced a tentative prefix. */
  show(text: string): void {
    if (!text.startsWith(this.shown)) this.clear()
    this.write(text.slice(this.shown.length))
  }

  clear(): void {
    this.discard()
    this.reset()
  }

  private write(text: string): void {
    if (!text) return
    this.shown += text
    this.emit(text)
  }
}
