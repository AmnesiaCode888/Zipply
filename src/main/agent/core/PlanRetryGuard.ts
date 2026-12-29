import type { AgentTaskState } from './Blackboard'
import { activeStep, fingerprint } from './PlanProgress'

interface PlanFeedback {
  planUpdated?: boolean
  rejected?: Array<{ op: string; id: string; code: string }>
}

// A revision can stay unchanged while a read or a check supplies missing proof.
// Rewording a result, a new call ID, or rereading unchanged bytes isn't new proof.
function evidenceKey(state?: AgentTaskState): string {
  const step = activeStep(state)
  // For a targeted step only the obligations decide completion. Reading an
  // unrelated file must not unlock another identical rejected transition.
  const last = !step?.obligations?.length && step?.evidence?.findLast(e => e.kind === step.kind)
  return fingerprint(JSON.stringify([state?.planRevision ?? 0, step?.id,
    step?.obligations?.map(o => [o.target, o.outcome, o.version]),
    last && [last.tool, last.outcome, last.source, last.read?.version]]))
}

/** Give rejected transitions a working turn to gather evidence. Before the
 * first revision, give a rejected creation one focused repair instead. */
export class PlanRetryGuard {
  private readonly rejectedAt = new Map<string, number>()
  private proof?: string
  private retryProof?: string
  private creationFailures = 0
  private failedCreationRound?: number

  get pending(): boolean { return this.retryProof !== undefined }
  get repairCreation(): boolean { return this.creationFailures >= 2 }

  rejectedCreationIn(round: number): boolean { return this.failedCreationRound === round }

  reset(): void {
    this.rejectedAt.clear()
    this.proof = this.retryProof = undefined
    this.creationFailures = 0
    this.failedCreationRound = undefined
  }

  observe(state: AgentTaskState | undefined, feedback: PlanFeedback | undefined, round: number): void {
    if (feedback?.planUpdated) {
      this.reset()
      return
    }
    const proof = evidenceKey(state)
    if (this.proof !== proof) {
      this.reset()
      this.proof = proof
    }
    // A bad graph, scope or revision leaves the same missing prerequisite as
    // invalid fields. Count whole creation batches, even when IDs change.
    if (!state?.planRevision && !state?.plan?.length &&
        feedback?.rejected?.some(r => r.op === 'add' || r.op === 'steps')) {
      if (this.failedCreationRound !== round) this.creationFailures++
      this.failedCreationRound = round
      this.retryProof = undefined
      return
    }
    // A repeat may be bundled with an unrelated operation, or reordered.
    const keys = feedback?.rejected?.map(({ op, id, code }) => JSON.stringify([op, id, code]))
    for (const key of keys?.length ? keys : ['invalid']) {
      const previous = this.rejectedAt.get(key)
      if (previous !== undefined && previous !== round) this.retryProof = proof
      this.rejectedAt.delete(key)
      this.rejectedAt.set(key, round)
      // Remember two maximum-size requests even on an unlimited run.
      if (this.rejectedAt.size > 64) this.rejectedAt.delete(this.rejectedAt.keys().next().value!)
    }
  }

  takePause(state?: AgentTaskState): boolean {
    const expected = this.retryProof
    this.retryProof = undefined
    return expected !== undefined && expected === evidenceKey(state)
  }
}
