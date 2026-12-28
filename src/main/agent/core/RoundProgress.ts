import { fingerprint } from './PlanProgress'

export interface RoundObservation {
  key: string
  failed: boolean
  idle: boolean
  discovery: boolean
}

// One model decision can launch a whole batch. Compare complete rounds so
// repeated calls inside a batch never count as repeated decisions.
export class RoundProgress {
  private emptyPolls = 0

  constructor(private readonly recent: string[]) {}

  reset(): void {
    this.recent.length = 0
    this.emptyPolls = 0
  }

  observe(batch: RoundObservation[]) {
    if (!batch.length) return
    if (batch.every(item => item.idle)) {
      this.recent.length = 0
      this.emptyPolls++
      if (this.emptyPolls === 12) return { hint: 'Background process produced no new output. Check whether it awaits input or hung.' }
      if (this.emptyPolls >= 24) return { stop: 'Фоновая команда долго не возвращает новых данных.' }
      return
    }
    this.emptyPolls = 0
    // ExplorationProgress checks versions and ranges for discovery-only rounds.
    if (batch.every(item => item.discovery && !item.failed)) {
      this.recent.length = 0
      return
    }
    const failed = batch.every(item => item.failed)
    this.recent.push(fingerprint(JSON.stringify(batch.map(item => item.key))))
    const end = this.recent.length - 1
    let period = 1
    let length = 1
    for (let step = 1; step <= 3; step++) {
      let i = end
      while (i >= step && this.recent[i] === this.recent[i - step]) i--
      if (end - i < step) continue
      period = step
      length = end - i + step
      break
    }
    if (this.recent.length > 8) this.recent.shift()
    if (length === 1) return
    const repeated = true
    if (period > 1) {
      if (length >= period * 3) return { repeated, stop: 'Агент повторяет цикл действий без нового результата.' }
      if (length === period * 2) return { repeated, hint: 'Repeating a cycle of tool calls without progress. Change strategy or report the blocker.' }
      return { repeated }
    }
    if (length >= (failed ? 6 : 7)) return {
      repeated, failed,
      stop: failed ? 'Одинаковые действия шесть раз подряд завершились ошибкой.' : 'Повторные действия не дали нового результата.'
    }
    if (length === 2 || length === 4) return {
      repeated, hint: failed
        ? 'The same tool calls keep failing. Diagnose the error and change approach, arguments or tool.'
        : 'Repeated tool calls added no new results. Change strategy, ask for a missing fact or finish with the result.'
    }
    return { repeated }
  }
}
