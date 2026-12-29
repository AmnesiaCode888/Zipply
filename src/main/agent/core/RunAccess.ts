import type { SandboxAccessMode } from '../../../shared/sandbox'
import type { ChatConfig } from '../services/chat/types'
import { withAbort } from '../../services/withAbort'

// Keep the revision in main-process memory. Even an immediate switch back to
// the original mode must not revive an outstanding grant.
interface Policy { revision: AbortController }
const policies = new WeakMap<ChatConfig, Policy>()
function policy(config: ChatConfig): Policy {
  let state = policies.get(config)
  if (!state) {
    state = { revision: new AbortController() }
    policies.set(config, state)
  }
  return state
}

export function updateAccessMode(config: ChatConfig, mode: SandboxAccessMode): void {
  if (config.accessMode === mode) return
  const state = policy(config)
  const previous = state.revision
  config.accessMode = mode
  state.revision = new AbortController()
  previous.abort(new Error(ACCESS_CHANGED))
}

export function shareAccessPolicy(parent: ChatConfig, child: ChatConfig): void {
  policies.set(child, policy(parent))
}

export const ACCESS_CHANGED = 'Режим доступа изменился. Повторно проверьте доступность действия и его результат перед повтором.'

export function captureAccess(config: ChatConfig = {}, signal?: AbortSignal) {
  const revision = policy(config).revision.signal
  const accessMode = config.accessMode
  const planMode = config.planMode
  const active = signal ? AbortSignal.any([signal, revision]) : revision
  const outdated = () => revision.aborted || accessMode !== config.accessMode || planMode !== config.planMode
  return {
    signal: active,
    outdated,
    canWrite: () => !outdated() && !config.planMode && config.accessMode !== 'read-only' && config.sandbox?.profile !== 'read-only',
    async confirm(request: (signal: AbortSignal) => Promise<boolean>) {
      if (outdated() || active.aborted) return false
      try {
        return await withAbort(request(active), active) && !outdated()
      } catch (error) {
        if (active.aborted) return false
        throw error
      }
    }
  }
}
