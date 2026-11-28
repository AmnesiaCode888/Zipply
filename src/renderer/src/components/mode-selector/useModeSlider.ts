import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { ModePopoverView, ModelOption, ReasoningEffort } from './types'
import {
  DEFAULT_MODEL_ID,
  DEFAULT_REASONING_EFFORT,
  ZIPPLY_MODELS,
  buildReasoningLevelsForModel,
  getReasoningEffortTitle,
  groupCensoredModelsByCompany,
  resolveCatalogModel,
  resolveSupportedReasoningEffort
} from './constants'

interface UseModeSliderProps {
  model?: string
  reasoningEffort?: ReasoningEffort
  onModelChange?: (modelId: string) => void
  onReasoningEffortChange?: (effort: ReasoningEffort) => void
  models?: readonly ModelOption[]
}

export function useModeSlider({
  model,
  reasoningEffort,
  onModelChange,
  onReasoningEffortChange,
  models
}: UseModeSliderProps) {
  const catalogModels = models && models.length > 0 ? models : ZIPPLY_MODELS
  const [internalModel, setInternalModel] = useState<string>(DEFAULT_MODEL_ID)
  const [internalEffort, setInternalEffort] = useState<ReasoningEffort>(DEFAULT_REASONING_EFFORT)
  const [isOpen, setIsOpen] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [dragFraction, setDragFraction] = useState<number | null>(null)
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const [isResetSpinning, setIsResetSpinning] = useState(false)

  const containerRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const pointerStartPos = useRef<{ x: number; y: number } | null>(null)

  const activeModel = useMemo(
    () => resolveCatalogModel(catalogModels, model ?? internalModel),
    [catalogModels, model, internalModel]
  )
  const zipplyModels = useMemo(
    () => catalogModels.filter(item => item.censorship === 'uncensored'),
    [catalogModels]
  )
  const companyGroups = useMemo(
    () => groupCensoredModelsByCompany(catalogModels),
    [catalogModels]
  )

  const [popoverView, setPopoverView] = useState<ModePopoverView>(() =>
    activeModel.censorship === 'censored' ? 'companies' : 'zipply'
  )

  // Keep view anchored to active model when popover is closed so SSR and reopen start on the right screen.
  useEffect(() => {
    if (isOpen) return
    setPopoverView(activeModel.censorship === 'censored' ? 'companies' : 'zipply')
  }, [isOpen, activeModel.censorship])

  const reasoningLevels = useMemo(
    () => buildReasoningLevelsForModel(activeModel),
    [activeModel]
  )
  const activeEffort = useMemo(
    () => resolveSupportedReasoningEffort(activeModel, reasoningEffort ?? internalEffort),
    [activeModel, reasoningEffort, internalEffort]
  )
  const activeEffortInfo = useMemo(
    () => activeEffort
      ? { value: activeEffort, label: activeEffort, title: getReasoningEffortTitle(activeEffort) }
      : null,
    [activeEffort]
  )
  const activeIndex = activeEffort ? reasoningLevels.findIndex(item => item.value === activeEffort) : -1
  const safeIndex = activeIndex === -1 ? 0 : activeIndex

  const setEffort = useCallback(
    (next: ReasoningEffort) => {
      setInternalEffort(next)
      onReasoningEffortChange?.(next)
    },
    [onReasoningEffortChange]
  )

  const setModel = useCallback(
    (nextModelId: string) => {
      const nextOption = resolveCatalogModel(catalogModels, nextModelId)
      setInternalModel(nextOption.id)
      onModelChange?.(nextOption.id)
      const supportedEffort = resolveSupportedReasoningEffort(nextOption, reasoningEffort ?? internalEffort)
      if (supportedEffort) {
        setInternalEffort(supportedEffort)
      }
    },
    [catalogModels, onModelChange, reasoningEffort, internalEffort]
  )

  const toggleOpen = useCallback(() => {
    setIsOpen(prev => {
      const next = !prev
      if (next) {
        setPopoverView(activeModel.censorship === 'censored' ? 'companies' : 'zipply')
      }
      return next
    })
  }, [activeModel.censorship])

  const isDefault =
    activeModel.id === DEFAULT_MODEL_ID && activeEffort === DEFAULT_REASONING_EFFORT

  const handleReset = useCallback(
    (e: React.MouseEvent): void => {
      e.stopPropagation()
      setIsResetSpinning(true)
      setPopoverView('zipply')
      setModel(DEFAULT_MODEL_ID)
      setEffort(DEFAULT_REASONING_EFFORT)
      setTimeout(() => setIsResetSpinning(false), 450)
    },
    [setEffort, setModel]
  )

  useEffect(() => {
    if (!isOpen) return

    const handleClickOutside = (e: MouseEvent): void => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false)
      }
    }

    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setIsOpen(false)
      } else if (!containerRef.current?.contains(e.target as Node) || reasoningLevels.length < 2) {
        return
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
        e.preventDefault()
        const next = Math.min(reasoningLevels.length - 1, safeIndex + 1)
        setEffort(reasoningLevels[next].value)
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
        e.preventDefault()
        const prev = Math.max(0, safeIndex - 1)
        setEffort(reasoningLevels[prev].value)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, safeIndex, reasoningLevels, setEffort])

  const stepDenominator = Math.max(1, reasoningLevels.length - 1)

  const computeStepFromPointer = useCallback(
    (clientX: number): { index: number; fraction: number } => {
      if (!trackRef.current || reasoningLevels.length < 2) {
        return { index: safeIndex, fraction: safeIndex / stepDenominator }
      }
      const rect = trackRef.current.getBoundingClientRect()
      const travel = Math.max(1, rect.width - 28)
      const relX = clientX - (rect.left + 14)
      const fraction = Math.max(0, Math.min(1, relX / travel))
      const nearestIndex = Math.round(fraction * stepDenominator)
      return { index: nearestIndex, fraction }
    },
    [safeIndex, stepDenominator, reasoningLevels.length]
  )

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (reasoningLevels.length < 2) return
    e.preventDefault()
    e.stopPropagation()
    pointerStartPos.current = { x: e.clientX, y: e.clientY }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)

    const { index, fraction } = computeStepFromPointer(e.clientX)
    setEffort(reasoningLevels[index].value)
    setDragFraction(fraction)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (reasoningLevels.length < 2) return
    if (!isDragging && !pointerStartPos.current) {
      const { index } = computeStepFromPointer(e.clientX)
      setHoveredIndex(index)
      return
    }

    if (!pointerStartPos.current) return
    e.preventDefault()

    const dx = Math.abs(e.clientX - pointerStartPos.current.x)
    const dy = Math.abs(e.clientY - pointerStartPos.current.y)

    if (!isDragging && (dx > 3 || dy > 3)) {
      setIsDragging(true)
    }

    const { index, fraction } = computeStepFromPointer(e.clientX)
    setDragFraction(fraction)
    const targetEffort = reasoningLevels[index].value
    if (targetEffort !== activeEffort) {
      setEffort(targetEffort)
    }
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (reasoningLevels.length < 2) return
    e.preventDefault()
    pointerStartPos.current = null
    setIsDragging(false)
    setDragFraction(null)
    const { index } = computeStepFromPointer(e.clientX)
    setEffort(reasoningLevels[index].value)
  }

  const handlePointerCancel = (): void => {
    pointerStartPos.current = null
    setIsDragging(false)
    setDragFraction(null)
    setHoveredIndex(null)
  }

  const handleMouseLeave = (): void => {
    if (!isDragging) {
      setHoveredIndex(null)
    }
  }

  const currentFraction =
    reasoningLevels.length < 2
      ? 1
      : isDragging && dragFraction !== null
        ? dragFraction
        : safeIndex / stepDenominator

  const maxStartFraction = reasoningLevels.length >= 2
    ? Math.max(0, (reasoningLevels.length - 2) / stepDenominator)
    : 0
  const maxProgress =
    reasoningLevels.length >= 2 && currentFraction > maxStartFraction
      ? Math.min(1, Math.max(0, (currentFraction - maxStartFraction) / Math.max(0.01, 1 - maxStartFraction)))
      : 0

  const isTopStep = activeEffort === 'max' || activeEffort === 'xhigh'
  const maxOpacity = isDragging ? maxProgress : isTopStep ? 1 : 0
  const isMax = isTopStep

  const thumbLeftStyle = `calc((100% - 28px) * ${currentFraction})`
  const activeFillWidthStyle =
    currentFraction >= 0.98 ? '100%' : `calc(22px + (100% - 28px) * ${currentFraction})`

  return {
    containerRef,
    trackRef,
    isOpen,
    setIsOpen,
    toggleOpen,
    popoverView,
    setPopoverView,
    zipplyModels,
    companyGroups,
    activeModel,
    reasoningLevels,
    activeEffort,
    activeEffortInfo,
    setModel,
    setEffort,
    isDefault,
    isDragging,
    hoveredIndex,
    isResetSpinning,
    handleReset,
    currentFraction,
    maxOpacity,
    isMax,
    thumbLeftStyle,
    activeFillWidthStyle,
    pointerHandlers: {
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerCancel: handlePointerCancel,
      onMouseLeave: handleMouseLeave
    }
  }
}
