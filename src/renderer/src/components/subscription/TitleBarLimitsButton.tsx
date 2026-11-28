import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, Gauge, RefreshCw } from '../../icons'
import type { UsageInfo, UserProfile } from '../../../../shared/auth'
import { getLimitsOverview } from '../../services/authDisplay'
import { UsageLimitsList } from './UsageLimitsList'

const PLANS_URL = 'https://web.zipply.my/plans'

export interface TitleBarLimitsProps {
  profile: UserProfile | null
  usage: UsageInfo | null
  busy?: boolean
  onRefresh?: () => void
  onOpenProfile?: () => void
  onOpenPlans?: () => void
}

export const TitleBarLimitsButton: React.FC<TitleBarLimitsProps> = ({
  profile,
  usage,
  busy = false,
  onRefresh,
  onOpenProfile,
  onOpenPlans
}) => {
  const [open, setOpen] = useState(false)
  const popoverId = useId()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: 0, top: 0, width: 312, maxHeight: 360 })

  const overview = getLimitsOverview(profile, usage)

  useEffect(() => {
    if (!open) return
    const onOutside = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!buttonRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false)
      }
    }
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpen(false)
        buttonRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onOutside)
    document.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('pointerdown', onOutside)
      document.removeEventListener('keydown', onEscape)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const place = (): void => {
      const rect = buttonRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(312, window.innerWidth - 24)
      setPosition({
        left: Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12)),
        top: rect.bottom + 8,
        width,
        maxHeight: Math.max(140, window.innerHeight - rect.bottom - 20)
      })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open])

  const toggleOpen = (): void => {
    const next = !open
    setOpen(next)
    if (next && !busy) {
      onRefresh?.()
    }
  }

  const ariaLabel = overview.remainingPercent !== null
    ? `Лимиты тарифа: осталось ${overview.remainingPercent}%`
    : 'Лимиты тарифа'

  const title = overview.lowestWindow
    ? `Лимиты тарифа (${overview.lowestWindow.label.toLowerCase()}): осталось ${overview.lowestWindow.remainingPercent}%`
    : 'Лимиты тарифа аккаунта'

  const highlightPlans = overview.isExhausted || overview.isLow || overview.category === 'free' || overview.category === 'limited'

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={toggleOpen}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={title}
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        className={`pointer-events-auto inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-all duration-150 active:scale-[0.98] border-none shadow-none cursor-pointer focus:outline-none ${
          open
            ? 'bg-hover-strong text-primary'
            : 'bg-hover text-secondary hover:bg-hover-strong hover:text-primary'
        }`}
      >
        {overview.isExhausted ? (
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF453A]" />
        ) : overview.isLow ? (
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF9F0A]" />
        ) : (
          <Gauge size={12.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 opacity-80" />
        )}
        {overview.remainingPercent !== null ? (
          <>
            {overview.planLabel && (
              <span className="hidden md:inline max-w-[84px] truncate text-secondary">
                {overview.planLabel} ·
              </span>
            )}
            <span
              className={`tabular-nums ${
                overview.isExhausted
                  ? 'text-[#FF453A]'
                  : overview.isLow
                    ? 'text-[#FF9F0A]'
                    : 'text-primary'
              }`}
            >
              <span className="hidden min-[440px]:inline">лимит </span>{overview.remainingPercent}%
            </span>
          </>
        ) : (
          <span className="max-w-[96px] truncate">{overview.planLabel || 'Лимиты'}</span>
        )}
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          id={popoverId}
          role="dialog"
          aria-label="Лимиты тарифа"
          className="fixed z-[110]"
          style={{
            left: position.left,
            top: position.top,
            width: position.width,
            WebkitAppRegion: 'no-drag'
          } as React.CSSProperties}
        >
          <div
            style={{ maxHeight: position.maxHeight }}
            className="popup-glass overflow-y-auto rounded-[22px] p-3.5 text-left border-[0.5px] border-hairline shadow-none"
          >
            <div className="flex items-center justify-between gap-2 px-0.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="text-[15.5px] font-semibold leading-[22px] text-primary">Лимиты тарифа</span>
                {overview.planLabel && (
                  <span className="shrink-0 rounded-full bg-control px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide text-primary">
                    {overview.planLabel}
                  </span>
                )}
              </div>
              {onRefresh && (
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={busy}
                  aria-label="Обновить лимиты"
                  title="Обновить"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-transparent text-secondary hover:bg-hover hover:text-primary active:scale-95 transition-colors disabled:opacity-45 border-none shadow-none cursor-pointer focus:outline-none"
                >
                  <RefreshCw size={13} strokeWidth={1.85} className={busy ? 'animate-spin' : ''} aria-hidden="true" />
                </button>
              )}
            </div>

            <p className="mt-1 px-0.5 text-[12.5px] leading-[18px] text-secondary">
              Квота вашего аккаунта. Не зависит от контекста этого чата.
            </p>

            <div className="mt-3 rounded-[16px] bg-hover px-3 py-2.5">
              <UsageLimitsList usage={usage} busy={busy} compact />
            </div>

            <div className="mt-3 flex items-center gap-2">
              {onOpenProfile && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    onOpenProfile()
                  }}
                  className="flex-1 min-h-8 rounded-full bg-control hover:bg-control-hover px-3 text-[12.5px] font-medium text-primary active:scale-[0.98] transition-colors border-none shadow-none cursor-pointer focus:outline-none"
                >
                  В профиль
                </button>
              )}
              <a
                href={PLANS_URL}
                target="_blank"
                rel="noreferrer"
                onClick={() => {
                  onOpenPlans?.()
                  setOpen(false)
                }}
                className={`inline-flex min-h-8 items-center justify-center gap-1 rounded-full px-3.5 text-[12.5px] font-medium active:scale-[0.98] transition-colors border-none shadow-none ${
                  highlightPlans
                    ? 'bg-accent hover:bg-accent-hover text-on-accent'
                    : 'bg-control hover:bg-control-hover text-primary'
                }`}
              >
                <span>Тарифы</span>
                <ArrowUpRight size={13} strokeWidth={2} aria-hidden="true" />
              </a>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  )
}
