import { editDistance, transliterateWord, type VoiceWakePreferences } from './wakeword-preferences'

const ZIPPLY_SLIP_RE =
  /(^|[^\p{L}\p{N}])(зип\s+ли|зиплик|зиппли|зеппли|зепли|зипле|zipley|zipli|zibli|ziply|zippy)(?=$|[^\p{L}\p{N}])/giu

function toPhoneticBase(raw: string): string {
  const lower = raw.toLowerCase().replace(/ё/g, 'е')
  const lat = /[а-я]/.test(lower) ? (transliterateWord(lower)[0] ?? lower) : lower
  return lat
    .replace(/c(?=[eiy])/g, 's')
    .replace(/ck/g, 'k')
    .replace(/ph/g, 'f')
    .replace(/qu/g, 'kv')
    .replace(/x/g, 'ks')
    .replace(/w/g, 'v')
    .replace(/c/g, 'k')
    .replace(/y/g, 'i')
    .replace(/([a-z])\1+/g, '$1')
}

function consonantSkeleton(raw: string): string {
  return toPhoneticBase(raw).replace(/[aeiou]/g, '')
}

function resolveZipplyTarget(wakeWords: readonly string[], isLatin: boolean): string {
  for (const raw of wakeWords) {
    const clean = raw.trim()
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (isLatin && lower === 'zipply') return clean
    if (!isLatin && lower === 'зипли') return clean
  }
  return isLatin ? 'Zipply' : 'Зипли'
}

/**
 * Repairs unambiguous phonetic slips of "Zipply"/"Зипли" and user-configured
 * dictionary terms for local ONNX models that do not accept text prompts.
 */
export function applyDictionaryCorrections(
  text: string,
  prefs: Pick<VoiceWakePreferences, 'wakeWords' | 'dictionaryWords'>
): string {
  const trimmed = text.trim()
  if (!trimmed) return text

  const hasZipplyWake = prefs.wakeWords.some((w) => {
    const lower = w.trim().toLowerCase()
    return lower === 'zipply' || lower === 'зипли'
  })

  let updated = hasZipplyWake
    ? trimmed.replace(ZIPPLY_SLIP_RE, (_m, lead: string, raw: string) => {
        const isLatin = /^[a-z\s]+$/i.test(raw)
        return `${lead}${resolveZipplyTarget(prefs.wakeWords, isLatin)}`
      })
    : trimmed

  if (!prefs.dictionaryWords.length) return updated

  const entries = prefs.dictionaryWords
    .map((term) => term.trim())
    .filter((term) => term.length > 0 && !/\s/.test(term))
    .map((canonical) => {
      const lower = canonical.toLowerCase().replace(/ё/g, 'е')
      const forms = new Set([lower, ...transliterateWord(lower)])
      const base = toPhoneticBase(lower)
      const skeleton = consonantSkeleton(lower)
      return { canonical, lower, forms, base, skeleton }
    })

  if (!entries.length) return updated

  return updated.replace(/[\p{L}\p{N}]+/gu, (token) => {
    const norm = token.toLowerCase().replace(/ё/g, 'е')
    const tokenBase = toPhoneticBase(norm)
    const tokenSkeleton = consonantSkeleton(norm)

    for (const entry of entries) {
      if (entry.forms.has(norm) || (norm.length >= 4 && tokenBase === entry.base)) {
        return entry.canonical
      }
      if (
        norm.length >= 5 &&
        entry.skeleton.length >= 4 &&
        tokenSkeleton === entry.skeleton &&
        tokenBase[0] === entry.base[0] &&
        Math.abs(tokenBase.length - entry.base.length) <= 2
      ) {
        return entry.canonical
      }
      if (norm.length >= 6) {
        for (const form of entry.forms) {
          if (form.length >= 6 && editDistance(norm, form) <= 1) {
            return entry.canonical
          }
        }
      }
    }
    return token
  })
}
