import type {
  CatalogModelOption,
  ModelCatalogStatus,
  ModelCensorship,
  ModelCompanyGroup,
  ModelCompanyId
} from '../../../../shared/models'
import type { ReasoningEffort } from '../../services/settingsService'

export type AiMode = 'low' | 'pro' | 'ultra'
export type {
  CatalogModelOption,
  ModelCatalogStatus,
  ModelCensorship,
  ModelCompanyGroup,
  ModelCompanyId,
  ReasoningEffort
}

export type ModelOption = CatalogModelOption
export type ModePopoverView = 'zipply' | 'companies'

export interface ReasoningLevelInfo {
  value: ReasoningEffort
  label: string
  title: string
}

export interface ModeInfo {
  label: string
  sublabel: string
}

export interface ModeSelectorProps {
  model?: string
  reasoningEffort?: ReasoningEffort
  onModelChange?: (modelId: string) => void
  onReasoningEffortChange?: (effort: ReasoningEffort) => void
  models?: readonly CatalogModelOption[]
  catalogStatus?: ModelCatalogStatus
  catalogError?: string | null
  catalogLoading?: boolean
  onRefreshCatalog?: () => void
  value?: AiMode
  onChange?: (mode: AiMode) => void
  uncensoredMode?: boolean
  onEnableUncensoredMode?: () => void
}
