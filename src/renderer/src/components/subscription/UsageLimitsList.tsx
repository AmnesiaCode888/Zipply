import React from 'react'
import type { UsageInfo } from '../../../../shared/auth'
import { formatLimitResetAt, getUsageRemainingPercent, getUsageWindows } from '../../services/authDisplay'

interface UsageLimitsListProps {
  usage: UsageInfo | null
  busy?: boolean
  compact?: boolean
}

function getBarToneClass(remainingPercent: number): string {
  if (remainingPercent <= 5) return 'bg-[#FF453A]'
  if (remainingPercent <= 15) return 'bg-[#FF9F0A]'
  return 'bg-accent'
}

function renderRemainingLabel(remainingPercent: number): React.ReactNode {
  if (remainingPercent <= 0) {
    return <span className="font-medium text-[#FF453A] tabular-nums">Исчерпан · 0%</span>
  }
  return (
    <span className="text-secondary">
      Осталось <strong className="font-semibold text-primary tabular-nums">{remainingPercent}%</strong>
    </span>
  )
}

export const UsageLimitsList: React.FC<UsageLimitsListProps> = ({ usage, busy = false, compact = false }) => {
  const windows = getUsageWindows(usage)
  const remainingPercent = getUsageRemainingPercent(usage)
  const barHeight = compact ? 'h-[5px]' : 'h-[6px]'
  const rowText = compact ? 'text-[12.5px] leading-[18px]' : 'text-[14.5px] leading-[21px]'
  const resetText = compact ? 'text-[11.5px] leading-[16px] text-secondary' : 'text-[12.5px] leading-[18px] text-secondary'

  if (windows.length > 0) {
    return (
      <div className={compact ? 'space-y-3' : 'space-y-4'}>
        {windows.map((windowItem) => {
          const resetLabel = formatLimitResetAt(windowItem.resetsAt)
          return (
            <div key={windowItem.label} className={compact ? 'space-y-1.5' : 'space-y-2'}>
              <div className={`flex items-center justify-between gap-3 ${rowText}`}>
                <span className="font-medium text-primary">{windowItem.label}</span>
                {renderRemainingLabel(windowItem.remainingPercent)}
              </div>
              <div
                role="progressbar"
                aria-label={`${windowItem.label}: осталось ${windowItem.remainingPercent}%`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={windowItem.remainingPercent}
                className={`w-full ${barHeight} rounded-full bg-track overflow-hidden border-none shadow-none`}
              >
                <div
                  className={`h-full rounded-full transition-all duration-500 ease-out ${getBarToneClass(windowItem.remainingPercent)}`}
                  style={{ width: `${windowItem.remainingPercent}%` }}
                />
              </div>
              {resetLabel && (
                <p className={resetText}>Обновление: {resetLabel}</p>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  if (remainingPercent !== null) {
    const resetLabel = formatLimitResetAt(usage?.resetAt)
    return (
      <div className={compact ? 'space-y-1.5' : 'space-y-2.5'}>
        <div className={`flex items-center justify-between gap-3 ${rowText}`}>
          <span className="font-medium text-primary">Доступный остаток</span>
          {renderRemainingLabel(remainingPercent)}
        </div>
        <div
          role="progressbar"
          aria-label={`Доступный остаток лимита: ${remainingPercent}%`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={remainingPercent}
          className={`w-full ${barHeight} rounded-full bg-track overflow-hidden border-none shadow-none`}
        >
          <div
            className={`h-full rounded-full transition-all duration-500 ease-out ${getBarToneClass(remainingPercent)}`}
            style={{ width: `${remainingPercent}%` }}
          />
        </div>
        {resetLabel && (
          <p className={resetText}>Обновление: {resetLabel}</p>
        )}
      </div>
    )
  }

  return (
    <p className={compact ? 'text-[12.5px] leading-[18px] text-secondary' : 'text-[14.5px] leading-[22px] text-secondary'}>
      {usage
        ? 'Тариф активен. Лимиты обновляются автоматически при запросах.'
        : busy
          ? 'Загрузка данных о лимитах…'
          : 'Данные о лимитах пока не получены. Нажмите «Обновить».'}
    </p>
  )
}
