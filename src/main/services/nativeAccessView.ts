import type { ZipplyAuthState, ZipplyCodeModel, ZipplyLimitsSnapshot } from '../../shared/auth'
import type { NativeAllowance } from '../../shared/native'

const balances = (models: ZipplyCodeModel[]): NativeAllowance[] =>
  models.flatMap((model) =>
    model.native_limit
      ? [
          {
            id: model.id,
            name: model.display_name,
            balance: model.native_limit,
            online: model.is_available,
            resumeAtUtc: model.resume_at_utc,
            is_beta: model.is_beta
          }
        ]
      : []
  )

function restrict(models: ZipplyCodeModel[], allowed: NativeAllowance[]) {
  const limits = new Map(allowed.map((row) => [row.id, row]))
  return models.flatMap((model) => {
    if (!model.native_limit) return [model]
    const latest = limits.get(model.id)
    if (!latest) return []
    return [
      {
        ...model,
        native_limit: latest.balance,
        is_beta: latest.is_beta ?? model.is_beta,
        ...(latest.online !== undefined && { is_available: latest.online, resume_at_utc: latest.resumeAtUtc ?? null })
      }
    ]
  })
}

function withAccess(limits: ZipplyLimitsSnapshot, allowed: NativeAllowance[]): ZipplyLimitsSnapshot {
  const copy = { ...limits }
  if (allowed.length) copy.native = allowed
  else delete copy.native
  return copy
}

// Both responses carry Native access. A slow /models probe may finish after a
// more recent revocation in /limits, or vice versa. Preserve the newest
// successful view without discarding independent wallet and catalog updates.
export class NativeAccessView {
  private issued = 0
  private applied = 0
  private current: NativeAllowance[] = []

  begin(): number {
    return ++this.issued
  }

  private accept(order: number, allowed: NativeAllowance[]): NativeAllowance[] {
    if (order > this.applied) {
      this.current = allowed
      this.applied = order
    }
    return this.current
  }

  limits(order: number, limits: ZipplyLimitsSnapshot, state: ZipplyAuthState) {
    const allowed = this.accept(order, limits.native ?? [])
    const models = restrict(state.models, allowed)
    const missing = allowed.some((row) => !models.some((model) => model.id === row.id))
    return {
      limits: withAccess(limits, allowed),
      models,
      ...(missing && { modelsFetchedAt: null })
    }
  }

  catalog(order: number, incoming: ZipplyCodeModel[], state: ZipplyAuthState) {
    const allowed = this.accept(order, balances(incoming))
    const models = restrict(incoming, allowed)
    return {
      models,
      modelsFetchedAt: allowed.every((row) => models.some((model) => model.id === row.id)) ? Date.now() : null,
      ...(state.limits && { limits: withAccess(state.limits, allowed) })
    }
  }
}
