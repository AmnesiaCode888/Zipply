import {
  DEFAULT_ZIPPLY_MODEL_ID,
  DEFAULT_ZIPPLY_REASONING_EFFORT,
  ZIPPLY_FALLBACK_MODELS,
  getReasoningEffortTitle,
  groupCensoredModelsByCompany,
  resolveCatalogModel,
  resolveSupportedReasoningEffort
} from '../../../../shared/models'
import { AiMode, ModeInfo, ModelOption, ReasoningEffort, ReasoningLevelInfo } from './types'

export const DEFAULT_MODEL_ID = DEFAULT_ZIPPLY_MODEL_ID
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = DEFAULT_ZIPPLY_REASONING_EFFORT

export const ZIPPLY_MODELS: readonly ModelOption[] = ZIPPLY_FALLBACK_MODELS

export const REASONING_LEVELS: readonly ReasoningLevelInfo[] = [
  { value: 'off', label: 'off', title: 'Без рассуждений' },
  { value: 'low', label: 'low', title: 'Лёгкое' },
  { value: 'high', label: 'high', title: 'Глубокое' },
  { value: 'max', label: 'max', title: 'Максимум' }
] as const

export {
  getReasoningEffortTitle,
  groupCensoredModelsByCompany,
  resolveCatalogModel,
  resolveSupportedReasoningEffort
}

export function buildReasoningLevelsForModel(
  model: Pick<ModelOption, 'reasoningLevels'>
): ReasoningLevelInfo[] {
  return model.reasoningLevels.map(level => ({
    value: level,
    label: level,
    title: getReasoningEffortTitle(level)
  }))
}

export function resolveModelOption(
  modelId?: string,
  catalog: readonly ModelOption[] = ZIPPLY_MODELS
): ModelOption {
  return resolveCatalogModel(catalog, modelId)
}

export function resolveReasoningLevel(
  effort?: string,
  levels: readonly ReasoningLevelInfo[] = REASONING_LEVELS
): ReasoningLevelInfo | null {
  if (levels.length === 0) return null
  return levels.find(r => r.value === effort) || levels[Math.min(2, levels.length - 1)]
}

// Kept for compatibility with legacy callers
export const AI_MODES: readonly AiMode[] = ['low', 'pro', 'ultra'] as const

export const MODE_INFO_MAP: Record<AiMode, ModeInfo> = {
  low: { label: 'low', sublabel: 'Низкая мощность' },
  pro: { label: 'pro', sublabel: 'Средняя мощность' },
  ultra: { label: 'ultra', sublabel: 'Максимальная мощность' }
}
