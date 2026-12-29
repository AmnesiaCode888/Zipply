import type { AgentTaskState } from './Blackboard'
import { activeStep, cleanProgress, hasCompletionEvidence } from './PlanProgress'

interface SentMessage {
  text: string
  files?: string[]
}

const MAX_REPORTS = 8
const MAX_TEXT = 8192
const MAX_OBSERVATIONS = 48
// Keep structured answers (code, quotes, lists, headings and tables) intact.
// A shared sentence, a similar finding or a stage title is never a match.
const plainParagraph = (text: string): boolean =>
  !!text && !/[\r\n]|^(?: {4}|\t)/.test(text) &&
  !/^(?:[#>\x60~|*+\[{<-]|\d+[.)]\s)/.test(text.trimStart())

const sameFiles = (a: string[] | undefined, b: string[] | undefined): boolean =>
  (!a && !b) || Boolean(a && b && a.length === b.length && a.every((value, i) => value === b[i]))

/** Per user turn, independent of temporary activity cards and context compaction.
 * Only messages actually delivered to the conversation enter this window. */
export class TurnMessages {
  private sent: SentMessage[] = []
  private readonly seen = new Set<string>()
  private workBatches = 0
  private prompted = false

  snapshot(): SentMessage[] {
    return structuredClone(this.sent)
  }

  restore(sent: SentMessage[] = []): void {
    this.sent = structuredClone(sent.slice(-MAX_REPORTS))
    this.seen.clear()
    this.workBatches = 0
    this.prompted = false
  }

  has(text: string, files?: string[]): boolean {
    const body = text.trim()
    return this.sent.some(item => item.text === body && (!files || sameFiles(item.files, files)))
  }

  remember(text: string, files?: string[]): void {
    this.sent.push({ text: text.trim(), ...(files && { files: [...files] }) })
    let length = this.sent.reduce((n, item) => n + item.text.length, 0)
    while (this.sent.length > MAX_REPORTS || length > MAX_TEXT) length -= this.sent.shift()!.text.length
    this.workBatches = 0
  }

  // Count batches with new observations, never tools, idle polls or bookkeeping.
  observe(keys: readonly string[]): void {
    let fresh = false
    for (const key of keys) {
      if (this.seen.has(key)) continue
      this.seen.add(key)
      if (this.seen.size > MAX_OBSERVATIONS) this.seen.delete(this.seen.values().next().value!)
      fresh = true
    }
    if (fresh) this.workBatches++
  }

  /** A hint on an existing request, never a request or publication of its own. */
  hint(state?: AgentTaskState): string | undefined {
    if (!this.workBatches) return
    if (this.prompted || this.sent.length) {
      if (this.workBatches < 5) return
    } else if (this.workBatches < 3) {
      // On a multi-step plan the first evidenced transition is a natural
      // opportunity. Never suggest the transition based on a title alone.
      const step = activeStep(state)
      const hasNext = state?.plan?.some(s => s.status === 'pending') || state?.queuedSteps?.some(s => s.status === 'pending')
      if (!step || !hasNext || !hasCompletionEvidence(step)) return
    }
    return '<system_reminder>If the entire request is complete, give the final answer. Otherwise, when you have a useful new finding, blocker or change of approach, put stage_message with action="message" first in the next work batch. Briefly give the observed fact and next step in the user’s language. Respect requests for silence. No status-only round, repetitions or guesses.</system_reminder>'
  }

  hintIncluded(): void {
    this.workBatches = 0
    this.prompted = true
  }

  /** Do not reintroduce a secret when the model repeats a redacted report
   * verbatim. Ordinary direct answers do not go through progress redaction. */
  safeReply(raw: string): string {
    const masked = this.sent.filter(item => /\[(?:скрыто|REDACTED)\]/.test(item.text))
    if (!masked.length) return raw
    const safe = cleanProgress(raw)
    return masked.some(item => safe.includes(item.text)) ? safe : raw
  }

  get hasReports(): boolean {
    return this.sent.some(item => plainParagraph(item.text))
  }

  /** Empty while the streamed prefix could still be a delivered paragraph.
   * Once nonempty, every later delta can stream directly. Match only a full
   * paragraph boundary, preserving the original whitespace of new content. */
  visibleReply(raw: string, streaming = false): string {
    if (!raw || !this.sent.length) return raw
    let rest = raw
    while (rest && raw.length - rest.length < MAX_TEXT) {
      const match = rest.match(/^([^\r\n]*)(\r?\n[ \t]*\r?\n)/)
      const paragraph = (match?.[1] ?? rest).trim()
      if (!match) {
        if (rest.length > MAX_TEXT || /^(?: {4}|\t)/.test(rest)) return rest
        if (this.sent.some(({ text }) => plainParagraph(text) &&
          (text === paragraph || (streaming && text.startsWith(paragraph))))) return ''
        return rest
      }
      if (match[1].length > MAX_TEXT || !plainParagraph(match[1]) || !this.has(paragraph)) return rest
      rest = rest.slice(match[0].length)
    }
    return rest
  }
}
