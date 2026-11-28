import { useCallback, useEffect, useState } from 'react'
import {
  createFallbackModelCatalogSnapshot,
  groupCensoredModelsByCompany,
  type ModelCatalogSnapshot,
  type ModelCompanyGroup
} from '../../../shared/models'

let sharedSnapshot: ModelCatalogSnapshot = createFallbackModelCatalogSnapshot('anonymous', null)
let hasLoadedOnce = false
const subscribers = new Set<(snapshot: ModelCatalogSnapshot) => void>()

function publishSnapshot(next: ModelCatalogSnapshot): void {
  sharedSnapshot = next
  for (const listener of subscribers) {
    listener(next)
  }
}

export function getCachedModelCatalogSnapshot(): ModelCatalogSnapshot {
  return sharedSnapshot
}

/**
 * Provides synchronized access to the Zipply + OAuth company model catalog across composer mounts.
 */
export function useModelCatalog() {
  const [snapshot, setSnapshot] = useState<ModelCatalogSnapshot>(() => sharedSnapshot)
  const [loading, setLoading] = useState<boolean>(false)

  useEffect(() => {
    subscribers.add(setSnapshot)
    const api = window.api?.models
    if (!api) {
      return () => {
        subscribers.delete(setSnapshot)
      }
    }

    let active = true
    const unsubscribe = api.onUpdated(next => {
      hasLoadedOnce = true
      publishSnapshot(next)
    })

    if (!hasLoadedOnce) {
      setLoading(true)
      void api.get()
        .then(next => {
          hasLoadedOnce = true
          publishSnapshot(next)
        })
        .catch(() => {})
        .finally(() => {
          if (active) setLoading(false)
        })
    }

    return () => {
      active = false
      subscribers.delete(setSnapshot)
      unsubscribe()
    }
  }, [])

  const refresh = useCallback(async (): Promise<ModelCatalogSnapshot> => {
    const api = window.api?.models
    if (!api) return sharedSnapshot
    setLoading(true)
    try {
      const next = await api.refresh()
      hasLoadedOnce = true
      publishSnapshot(next)
      return next
    } finally {
      setLoading(false)
    }
  }, [])

  const companyGroups: ModelCompanyGroup[] = groupCensoredModelsByCompany(snapshot.models)

  return {
    snapshot,
    models: snapshot.models,
    companyGroups,
    loading,
    refresh
  }
}
