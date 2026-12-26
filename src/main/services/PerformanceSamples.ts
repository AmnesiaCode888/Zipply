import { AsyncLocalStorage } from 'node:async_hooks'
export const taskContext = new AsyncLocalStorage<number>()
// Closed schema. Never include prompts, commands, tool arguments, file names or credentials.
export type Measure = Record<string, number>
type Sink = (sample: Measure) => void
let sink: Sink | undefined
export function bindMeasurements(next?: Sink): void { sink = next }
export function measure(sample: Measure): void {
  try { sink?.(sample) } catch { /* Observability cannot interrupt a run. */ }
}
