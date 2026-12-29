import { createHash } from 'node:crypto'
import type { OpenAiMessage } from './ContextCompactor'

export interface ReadRange {
  path: string
  version: string
  start: number
  end: number
  /** True only for a complete text file, including all columns. */
  complete?: boolean
}

const discovery = new Set(['read_file', 'find_files', 'list_dir', 'grep_files', 'code_intel'])
const bookkeeping = new Set(['stage_message', 'update_plan'])

// Count model decisions, not files: one parallel batch is one opportunity to change course.
const FOCUS_AFTER_ROUNDS = 4
const REASSESS_INTERVAL = 8
const STALE_ROUNDS_PER_ATTEMPT = 3

type Observation = { name: string; result: string; data?: unknown }

export interface ExplorationSnapshot {
  files: Array<[string, { version: string; spans: [number, number][] }]>
  outputs: string[]
  stale: number
  rounds: number
  recovering: boolean
}

/** One assessment per model round. New evidence can trigger a focus hint, never a stop. */
export class ExplorationProgress {
  static isDiscovery(name: string): boolean {
    return discovery.has(name)
  }

  private readonly files = new Map<string, { version: string; spans: [number, number][] }>()
  private readonly outputs = new Set<string>()
  private rounds = 0
  private stale = 0
  private recovering = false
  private refocused = false

  constructor(saved?: ExplorationSnapshot) {
    if (!saved) return
    for (const [file, info] of saved.files) this.files.set(file, info)
    for (const id of saved.outputs) this.outputs.add(id)
    this.stale = saved.stale
    this.rounds = saved.rounds
    this.recovering = saved.recovering
  }

  snapshot(): ExplorationSnapshot {
    return {
      files: [...this.files].slice(-24).map(([file, info]) => [file, { ...info, spans: info.spans.slice(-8) }]),
      outputs: [...this.outputs].slice(-32), stale: this.stale, rounds: this.rounds, recovering: this.recovering
    }
  }

  private observeRange(range: ReadRange): boolean {
    const { path, version, start, end } = range
    const prior = this.files.get(path)
    const spans = prior?.version === version ? prior.spans : []
    if (spans.some(([lo, hi]) => lo <= start && hi >= end)) return false
    let left = start
    let right = end
    const remaining = spans.filter(([lo, hi]) => {
      if (hi < start - 1 || lo > end + 1) return true
      left = Math.min(left, lo)
      right = Math.max(right, hi)
      return false
    })
    remaining.push([left, right])
    this.files.set(path, { version, spans: remaining })
    return true
  }

  observe(batch: Observation[]): 'focus' | 'recover' | 'blocked' | undefined {
    const reads = batch.filter(call => discovery.has(call.name))
    const otherWork = batch.some(call => !discovery.has(call.name) && !bookkeeping.has(call.name))
    if (otherWork) {
      this.stale = 0
      this.rounds = 0
      this.recovering = false
    }
    if (!reads.length) return
    let fresh = false
    for (const call of reads) {
      const data = call.data as { range?: ReadRange; ranges?: ReadRange[]; count?: number } | undefined
      const ranges = data?.range ? [data.range] : data?.ranges ?? []
      for (const range of ranges) {
        if (this.observeRange(range)) fresh = true
      }
      if (ranges.length && ranges.length === (data?.count ?? 1)) continue
      const key = createHash('sha256').update(call.name).update(call.result).digest('hex')
      if (!this.outputs.has(key)) fresh = true
      this.outputs.add(key)
    }
    if (otherWork) return
    this.rounds++
    if (fresh) {
      this.stale = 0
      this.recovering = false
      // A sustained survey also needs a strategy change, but novel evidence cannot trigger a stop.
      if (this.rounds === FOCUS_AFTER_ROUNDS) return 'focus'
      if (this.rounds % REASSESS_INTERVAL === 0) {
        this.refocused = true
        return 'recover'
      }
      return
    }
    this.stale++
    if (this.stale === STALE_ROUNDS_PER_ATTEMPT - 1) return 'focus'
    if (this.stale < STALE_ROUNDS_PER_ATTEMPT) return
    if (this.recovering) return 'blocked'
    this.recovering = true
    this.refocused = true
    this.stale = 0
    return 'recover'
  }

  summary(): string {
    return [...this.files].slice(-8).map(([path, file]) =>
      `${path.slice(-160)} (${file.spans.slice(-4).map(span => span.join('–')).join(', ')})`
    ).join('; ')
  }

  /** Keep tool call/result pairs and preserve prefix cache by default. */
  project(messages: OpenAiMessage[], options?: { preservePrefixCache?: boolean }): OpenAiMessage[] {
    if (options?.preservePrefixCache !== false) return messages
    if (!this.refocused) return messages
    const seen = new Set<string>()
    const projected = messages.slice()
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message.role !== 'tool' || !discovery.has(message.name ?? '') || typeof message.content !== 'string') continue
      if (seen.has(message.content) && message.content.length > 100) {
        projected[i] = { ...message, content: '[Duplicate result omitted. Identical content appears below.]' }
      }
      seen.add(message.content)
    }
    return projected
  }
}
