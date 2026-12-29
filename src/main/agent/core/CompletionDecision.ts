import type { AgentRunReason, AgentTaskOutcome, AgentVerificationStatus } from '../../../shared/agentEvents'

interface CompletionState {
  status: AgentVerificationStatus
  expectsChange: boolean
  changed: boolean
  criteria: boolean
  explicitCriteria: boolean
  requiresCheck: boolean
  pendingChecks: boolean
  unfinishedPlan: boolean
  canAdvancePlan: boolean
  conditionalNoChange?: boolean
  conditionalUnproven?: boolean
  deliveryRetried: boolean
  verificationRetried: boolean
  hasText: boolean
  pendingInput: boolean
  overTime: boolean
  overBudget: boolean
  lastRound: boolean
}

/** Called after team synchronization and rechecking the live workspace.
 * Delivery and verification get independent bounded retries. Returning the
 * user's answer does not imply completion of the requested work. */
export function decideCompletion(s: CompletionState) {
  // An explicitly requested no-write answer can make the edit branch
  // inapplicable. It neither supplies command evidence nor completes steps.
  const conditionalNoChange = !!s.conditionalNoChange && s.hasText && !s.pendingInput && !s.changed &&
    !s.pendingChecks && !s.requiresCheck && !s.criteria && !s.explicitCriteria && s.status !== 'failed'
  const unsupported = !conditionalNoChange && !!(s.conditionalNoChange || s.conditionalUnproven)
  const unfinished = s.unfinishedPlan && !conditionalNoChange
  // A test proposed by the agent cannot substitute for a requested workspace change.
  const missingChange = !conditionalNoChange && !unsupported && s.expectsChange && !s.changed &&
    !(s.criteria && !s.explicitCriteria && s.status === 'verified')
  const needsCheck = s.requiresCheck || s.explicitCriteria || s.pendingChecks
  const workUnverified = missingChange || s.pendingChecks ||
    ((needsCheck || s.criteria || s.status === 'failed') && s.status !== 'verified')
  const canContinue = !s.overTime && !s.overBudget && !s.lastRound
  const retryWork = missingChange ? !s.deliveryRetried : needsCheck && !s.verificationRetried
  const action = !canContinue ? 'finish'
    : s.pendingInput ? 'steer'
    : workUnverified && retryWork ? 'recover'
    : !conditionalNoChange && !unsupported && s.canAdvancePlan ? 'plan' : 'finish'
  const outcome: AgentTaskOutcome = s.pendingInput || unsupported || workUnverified || unfinished || !s.hasText
    ? 'unverified' : !conditionalNoChange && s.status === 'verified' ? 'verified' : 'answered'
  const reason: AgentRunReason = s.overBudget ? 'limit_tokens' : s.overTime ? 'limit_time'
    : s.pendingInput || unsupported || unfinished ? 'incomplete' : 'completed'
  return { action, missingChange, workUnverified, reason, outcome, conditionalNoChange }
}
