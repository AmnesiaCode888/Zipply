import React from 'react'
import { ModeSelectorProps } from './types'
import { useModeSlider } from './useModeSlider'
import { ModePopover } from './ModePopover'
import { ModeTriggerButton } from './ModeTriggerButton'

export const ModeSelector: React.FC<ModeSelectorProps> = ({
  model,
  reasoningEffort,
  onModelChange,
  onReasoningEffortChange,
  models,
  catalogStatus,
  catalogError,
  catalogLoading,
  onRefreshCatalog,
  uncensoredMode = false
}) => {
  const {
    containerRef,
    trackRef,
    isOpen,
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
    pointerHandlers
  } = useModeSlider({
    model,
    reasoningEffort,
    onModelChange,
    onReasoningEffortChange,
    models
  })

  return (
    <div ref={containerRef} className="relative inline-flex items-center select-none">
      <ModePopover
        isOpen={isOpen}
        popoverView={popoverView}
        onChangeView={setPopoverView}
        zipplyModels={zipplyModels}
        companyGroups={companyGroups}
        activeModel={activeModel}
        reasoningLevels={reasoningLevels}
        activeEffort={activeEffort}
        activeEffortInfo={activeEffortInfo}
        onSelectModel={setModel}
        onSelectEffort={setEffort}
        isDefault={isDefault}
        isMax={isMax}
        isUncensored={uncensoredMode}
        isResetSpinning={isResetSpinning}
        onReset={handleReset}
        catalogStatus={catalogStatus}
        catalogError={catalogError}
        catalogLoading={catalogLoading}
        onRefreshCatalog={onRefreshCatalog}
        trackRef={trackRef}
        pointerHandlers={pointerHandlers}
        isDragging={isDragging}
        currentFraction={currentFraction}
        activeFillWidthStyle={activeFillWidthStyle}
        maxOpacity={maxOpacity}
        hoveredIndex={hoveredIndex}
        thumbLeftStyle={thumbLeftStyle}
      />

      <ModeTriggerButton
        activeModel={activeModel}
        activeEffort={activeEffort}
        isOpen={isOpen}
        onClick={toggleOpen}
      />
    </div>
  )
}
