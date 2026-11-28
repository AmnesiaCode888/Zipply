import React from 'react'
import { ChevronLeft, ChevronRight, RotateCcw, RotateCw, Check } from '../../icons'
import { ActivityLabel } from '../ActivityLabel'
import { ModelCompanyIcon } from './ModelCompanyIcon'
import {
  ModePopoverView,
  ModelCatalogStatus,
  ModelCompanyGroup,
  ModelCompanyId,
  ModelOption,
  ReasoningEffort,
  ReasoningLevelInfo
} from './types'
import { ModeSliderTrack } from './ModeSliderTrack'

interface ModePopoverProps {
  isOpen: boolean
  popoverView: ModePopoverView
  onChangeView: (view: ModePopoverView) => void
  zipplyModels: readonly ModelOption[]
  companyGroups: readonly ModelCompanyGroup[]
  activeModel: ModelOption
  reasoningLevels: readonly ReasoningLevelInfo[]
  activeEffort: ReasoningEffort | null
  activeEffortInfo: ReasoningLevelInfo | null
  onSelectModel: (modelId: string) => void
  onSelectEffort: (effort: ReasoningEffort) => void
  isDefault: boolean
  isMax: boolean
  isUncensored: boolean
  isResetSpinning: boolean
  onReset: (e: React.MouseEvent) => void
  catalogStatus?: ModelCatalogStatus
  catalogError?: string | null
  catalogLoading?: boolean
  onRefreshCatalog?: () => void
  trackRef: React.RefObject<HTMLDivElement>
  pointerHandlers: {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void
    onPointerCancel: () => void
    onMouseLeave: () => void
  }
  isDragging: boolean
  currentFraction: number
  activeFillWidthStyle: string
  maxOpacity: number
  hoveredIndex: number | null
  thumbLeftStyle: string
}

const PREVIEW_COMPANY_ICONS: ReadonlyArray<{ companyId: ModelCompanyId; modelId: string }> = [
  { companyId: 'openai', modelId: 'openai-gpt-62-astra' },
  { companyId: 'anthropic', modelId: 'claude-sonnet-5-5' },
  { companyId: 'google', modelId: 'gemini-4-neon' }
]

export const ModePopover: React.FC<ModePopoverProps> = ({
  isOpen,
  popoverView,
  onChangeView,
  zipplyModels,
  companyGroups,
  activeModel,
  reasoningLevels,
  activeEffort,
  activeEffortInfo,
  onSelectModel,
  onSelectEffort,
  isDefault,
  isMax,
  isUncensored,
  isResetSpinning,
  onReset,
  catalogStatus = 'anonymous',
  catalogError,
  catalogLoading = false,
  onRefreshCatalog,
  trackRef,
  pointerHandlers,
  isDragging,
  currentFraction,
  activeFillWidthStyle,
  maxOpacity,
  hoveredIndex,
  thumbLeftStyle
}) => {
  const renderModelRow = (item: ModelOption, showDescription: boolean) => {
    const selected = item.id === activeModel.id
    return (
      <button
        key={item.id}
        type="button"
        role="radio"
        aria-checked={selected}
        disabled={!item.isAvailable}
        onClick={() => {
          if (item.isAvailable) onSelectModel(item.id)
        }}
        className={`w-full flex items-center gap-2.5 px-2.5 ${showDescription ? 'py-2' : 'py-1.5'} rounded-[16px] text-left transition-colors duration-150 border-none shadow-none focus:outline-none ${
          !item.isAvailable
            ? 'opacity-45 cursor-not-allowed bg-transparent'
            : selected
              ? 'bg-control text-primary cursor-pointer'
              : 'bg-transparent hover:bg-hover active:bg-control-hover text-primary cursor-pointer'
        }`}
      >
        <ModelCompanyIcon
          companyId={item.companyId}
          modelId={item.id}
          size={16}
          className={selected ? 'text-primary' : 'text-secondary'}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] font-medium text-primary leading-[19px]">
            {item.displayName}
          </span>
          {showDescription && item.description && (
            <span className="block truncate text-[12px] text-secondary leading-[16px]">
              {item.description}
            </span>
          )}
        </span>
        {item.isAvailable && (
          <span
            aria-hidden="true"
            className={`w-[18px] h-[18px] shrink-0 rounded-full flex items-center justify-center transition-colors ${
              selected
                ? 'bg-accent text-on-accent'
                : 'bg-track text-transparent'
            }`}
          >
            {selected && <Check size={11} strokeWidth={2.75} />}
          </span>
        )}
      </button>
    )
  }

  return (
    <div
      aria-hidden={!isOpen}
      className={`
        absolute bottom-[calc(100%+8px)] right-0 z-50
        popup-glass w-[304px] max-w-[calc(100vw-32px)] rounded-[23px] p-1.5
        flex flex-col shadow-none border-[0.5px] border-hairline
        transition-all duration-300
        ${
          isOpen
            ? 'opacity-100 scale-100 translate-y-0 pointer-events-auto'
            : 'invisible opacity-0 scale-[0.95] translate-y-1.5 pointer-events-none'
        }
      `}
      style={{
        transformOrigin: 'bottom right',
        transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)'
      }}
    >
      {/* Reasoning Power Block (adapts dynamically to the active model) */}
      <div className="px-2 pt-1.5 pb-1.5 flex flex-col gap-2">
        <div className="flex items-start justify-between px-0.5">
          <div className="flex flex-col items-start select-none">
            <span className="text-[12px] font-medium text-secondary leading-none">
              Мощность
            </span>
            <span
              className={`text-[15px] font-semibold tracking-tight mt-1 leading-none transition-colors duration-250 ${
                !activeEffortInfo
                  ? 'text-secondary'
                  : isUncensored
                    ? isMax
                      ? 'text-[#FF9F0A]'
                      : 'text-[#FF453A]'
                    : isMax
                      ? 'text-[#A855F7]'
                      : activeEffort === 'off'
                        ? 'text-secondary'
                        : 'text-accent'
              }`}
            >
              <ActivityLabel
                variant="access"
                text={activeEffortInfo ? activeEffortInfo.title : 'Фиксированная'}
              />
            </span>
          </div>

          <button
            type="button"
            disabled={isDefault}
            onClick={onReset}
            title="Сбросить на Zipply Pro · high"
            aria-label="Сбросить модель и мощность по умолчанию"
            className="w-7 h-7 rounded-full flex items-center justify-center text-secondary hover:text-primary hover:bg-hover disabled:opacity-35 disabled:cursor-default transition-colors focus:outline-none cursor-pointer border-none shadow-none"
          >
            <RotateCcw
              size={13}
              strokeWidth={2.2}
              className={`transition-transform duration-450 ease-out ${
                isResetSpinning ? '-rotate-180 text-strong' : ''
              }`}
            />
          </button>
        </div>

        <ModeSliderTrack
          trackRef={trackRef}
          pointerHandlers={pointerHandlers}
          levels={reasoningLevels}
          activeEffort={activeEffort}
          onSelectEffort={onSelectEffort}
          isDragging={isDragging}
          currentFraction={currentFraction}
          activeFillWidthStyle={activeFillWidthStyle}
          maxOpacity={maxOpacity}
          isMax={isMax}
          isUncensored={isUncensored}
          hoveredIndex={hoveredIndex}
          thumbLeftStyle={thumbLeftStyle}
        />
      </div>

      <div className="h-px bg-divider opacity-45 mx-2 my-1" />

      {/* Morphing Model Panel */}
      {popoverView === 'zipply' ? (
        <div key="zipply" className="mode-popover-stage flex flex-col gap-1">
          <div className="flex items-center justify-between px-2.5 pt-0.5 pb-0.5 select-none">
            <span className="text-[12px] font-medium text-secondary">Zipply</span>
            <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-primary border-none shadow-none">
              Без цензуры
            </span>
          </div>

          <div className="flex flex-col gap-0.5" role="radiogroup" aria-label="Модели Zipply без цензуры">
            {zipplyModels.map(item => renderModelRow(item, true))}
          </div>

          <div className="h-px bg-divider opacity-45 mx-2 my-0.5" />

          <button
            type="button"
            onClick={() => onChangeView('companies')}
            className="w-full flex items-center justify-between gap-2.5 px-3 py-2 rounded-[17px] bg-hover hover:bg-hover-strong active:bg-control-hover text-left transition-colors duration-150 border-none shadow-none cursor-pointer focus:outline-none"
          >
            <span className="flex items-center gap-1 shrink-0 text-secondary" aria-hidden="true">
              {PREVIEW_COMPANY_ICONS.map(preview => (
                <ModelCompanyIcon
                  key={preview.companyId}
                  companyId={preview.companyId}
                  modelId={preview.modelId}
                  size={13}
                />
              ))}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13.5px] font-medium text-primary leading-[18px]">
                Обычные модели
              </span>
              <span className="block truncate text-[11.5px] text-secondary leading-[15px]">
                По компаниям · с цензурой
              </span>
            </span>
            <ChevronRight size={15} className="shrink-0 text-secondary" />
          </button>
        </div>
      ) : (
        <div key="companies" className="mode-popover-stage flex flex-col gap-1">
          {/* Header with Back to Zipply & Censorship Badge */}
          <div className="flex items-center justify-between gap-1.5 px-1 pt-0.5 pb-0.5">
            <button
              type="button"
              onClick={() => onChangeView('zipply')}
              className="rounded-full bg-hover hover:bg-hover-strong active:bg-control-hover px-2.5 py-1 flex items-center gap-1 text-[12.5px] font-medium text-primary transition-colors border-none shadow-none cursor-pointer focus:outline-none"
            >
              <ChevronLeft size={13} className="shrink-0 text-secondary" />
              <span>Zipply</span>
              <span className="text-[11px] font-normal text-secondary">· без цензуры</span>
            </button>

            <div className="flex items-center gap-1">
              <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-secondary select-none border-none shadow-none">
                С цензурой
              </span>
              {onRefreshCatalog && (
                <button
                  type="button"
                  onClick={onRefreshCatalog}
                  disabled={catalogLoading}
                  aria-label="Обновить каталог моделей"
                  title="Обновить список моделей"
                  className="w-6 h-6 rounded-full flex items-center justify-center text-secondary hover:text-primary hover:bg-hover disabled:opacity-45 transition-colors border-none shadow-none cursor-pointer focus:outline-none"
                >
                  <RotateCw size={12} className={catalogLoading ? 'animate-spin' : ''} />
                </button>
              )}
            </div>
          </div>

          {companyGroups.length > 0 ? (
            <>
              <div
                className="flex flex-col gap-2 max-h-[272px] overflow-y-auto code-scrollbar pr-0.5"
                role="radiogroup"
                aria-label="Обычные модели по компаниям с цензурой"
              >
                {companyGroups.map(group => (
                  <div key={group.companyId} className="flex flex-col gap-0.5">
                    <div className="px-2.5 pt-1 pb-0.5 flex items-center gap-1.5 text-[11.5px] font-medium text-muted select-none">
                      <ModelCompanyIcon companyId={group.companyId} size={11} className="opacity-80" />
                      <span>{group.companyName}</span>
                    </div>
                    {group.models.map(item => renderModelRow(item, false))}
                  </div>
                ))}
              </div>

              {catalogError && (
                <div className="px-2.5 pb-1 text-[11.5px] leading-[15px] text-secondary">
                  {catalogError}
                </div>
              )}
            </>
          ) : (
            <div className="rounded-[17px] bg-hover px-3 py-3 flex flex-col items-start gap-2 text-[12.5px] leading-[17px] text-secondary">
              <span>
                {catalogLoading
                  ? 'Загрузка доступных моделей…'
                  : catalogStatus === 'anonymous'
                    ? 'Войдите в аккаунт Zipply, чтобы выбрать обычные модели компаний.'
                    : catalogError || 'Обычные модели временно недоступны.'}
              </span>
              {onRefreshCatalog && catalogStatus !== 'anonymous' && !catalogLoading && (
                <button
                  type="button"
                  onClick={onRefreshCatalog}
                  className="rounded-full bg-control hover:bg-control-hover px-3 py-1 text-[12px] font-medium text-primary border-none shadow-none cursor-pointer focus:outline-none"
                >
                  Повторить
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
