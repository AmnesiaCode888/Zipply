// Process-local opt-ins for controlled comparisons. Nothing here grants access.
export interface HarnessExperiments {
  autoStages?: boolean
  deferredTools?: boolean
  recall?: boolean
  batch?: 'aggregate' | 'code'
  team?: 'solo' | 'parallel-read' | 'partitioned'
}

export function harnessExperiments(value = process.env.ZIPPLY_HARNESS_EXPERIMENTS): HarnessExperiments {
  const result: HarnessExperiments = {}
  for (const token of (value ?? '').split(',').map(s => s.trim())) {
    switch (token) {
      case 'autoStages': case 'deferredTools': case 'recall': result[token] = true; break
      case 'aggregate': case 'code': result.batch = token; break
      case 'solo': case 'parallel-read': case 'partitioned': result.team = token; break
    }
  }
  return result
}
