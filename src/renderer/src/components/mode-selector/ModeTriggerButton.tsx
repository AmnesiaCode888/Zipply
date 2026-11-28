import React from 'react'
import { ChevronDown } from '../../icons'
import { SmoothActivityLabel } from '../ActivityLabel'
import { ModelCompanyIcon } from './ModelCompanyIcon'
import { ModelOption, ReasoningEffort } from './types'

interface ModeTriggerButtonProps {
  activeModel: ModelOption
  activeEffort: ReasoningEffort | null
  isOpen: boolean
  onClick: () => void
}

export const ModeTriggerButton: React.FC<ModeTriggerButtonProps> = ({
  activeModel,
  activeEffort,
  isOpen,
  onClick
}) => {
  const censorshipLabel = activeModel.censorship === 'uncensored' ? 'без цензуры' : 'с цензурой'
  const triggerText = activeEffort ? `${activeModel.shortName} · ${activeEffort}` : activeModel.shortName
  const ariaLabel = activeEffort
    ? `Модель: ${activeModel.displayName} (${censorshipLabel}), мощность: ${activeEffort}`
    : `Модель: ${activeModel.displayName} (${censorshipLabel})`

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      aria-expanded={isOpen}
      className={`
        h-[34px] max-w-full rounded-full px-3 flex items-center justify-center gap-1.5
        transition-all duration-250 cursor-pointer select-none focus:outline-none border-none shadow-none
        ${
          isOpen
            ? 'bg-control text-primary'
            : 'bg-transparent hover:bg-hover active:scale-95 text-secondary hover:text-primary'
        }
      `}
    >
      <ModelCompanyIcon companyId={activeModel.companyId} modelId={activeModel.id} size={14} className="opacity-90" />
      <span className="text-[14px] font-medium tracking-tight whitespace-nowrap inline-flex items-center min-w-0">
        <SmoothActivityLabel text={triggerText} />
      </span>
      <ChevronDown
        size={14}
        strokeWidth={2.2}
        className={`transition-transform duration-250 text-secondary shrink-0 ${
          isOpen ? 'rotate-180 text-strong' : ''
        }`}
      />
    </button>
  )
}
