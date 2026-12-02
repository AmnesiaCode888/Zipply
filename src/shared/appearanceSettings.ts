export const APPEARANCE_STORAGE_KEY = 'zipply_appearance_v1'
export const DEFAULT_ACCENT = '#0088ff'
export const MIN_INTERFACE_SCALE = 80
export const MAX_INTERFACE_SCALE = 125

export type InterfaceScale = number | null

export interface AppearanceSettings {
  scale: InterfaceScale
  accent: string
}

export function isInterfaceScale(value: unknown): value is InterfaceScale {
  return value === null || (
    typeof value === 'number' && Number.isInteger(value) &&
    value >= MIN_INTERFACE_SCALE && value <= MAX_INTERFACE_SCALE
  )
}

export function isAccentColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
}

export function parseAppearanceSettings(raw: string | null): AppearanceSettings {
  try {
    const value = JSON.parse(raw ?? 'null') as Partial<AppearanceSettings> | null
    return {
      scale: isInterfaceScale(value?.scale) ? value.scale : null,
      accent: isAccentColor(value?.accent) ? value.accent.toLowerCase() : DEFAULT_ACCENT
    }
  } catch {
    return { scale: null, accent: DEFAULT_ACCENT }
  }
}
