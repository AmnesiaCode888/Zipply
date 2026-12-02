export type VoiceSensitivityPreset = 'strict' | 'balanced' | 'sensitive'
export type VoiceLanguagePreference = 'auto' | 'ru' | 'en'
export type VoiceWakeAgentPreset = 'jarvis' | 'zipply'

export interface VoiceWakePreferences {
  wakeAgent: VoiceWakeAgentPreset
  sensitivity: VoiceSensitivityPreset
  language: VoiceLanguagePreference
  micGain: number
  wakeWords: string[]
  dictionaryWords: string[]
  customWordsAssist: boolean
  antiNoiseVerify: boolean
  speakerVerifyEnabled: boolean
  speakerVerifyThreshold: number
  continuedConversation: boolean
  bargeInEnabled: boolean
  soundCuesEnabled: boolean
}

export interface SensitivityParams {
  threshold: number
  instantScoreThreshold: number
  minConsecutiveHits: number
  minRms: number
  minVadProb: number
  minActiveSpeechFrames: number
  noiseFloorMultiplier: number
}

export interface WakePhraseMatchResult {
  matched: boolean
  matchedWord: string
  commandText: string
}

const STORAGE_KEY = 'zipply.voice.preferences.v1'

const DEFAULT_WAKE_WORDS = ['Zipply', 'Зипли']
const JARVIS_PRESET_WAKE_WORDS = ['Jarvis', 'Джарвис', 'Hey Jarvis', 'Хей Джарвис', 'Привет Jarvis', 'Привет Джарвис']
const ZIPPLY_PRESET_WAKE_WORDS = ['Hey Zipply', 'Zipply', 'Зипли', 'Хей Зипли', 'Привет Zipply', 'Привет Зипли']

const JARVIS_PHONETIC_VARIANTS = [
  'jarvis',
  'hey jarvis',
  'jarvas',
  'jarvish',
  'jarves',
  'джарвис',
  'хей джарвис',
  'хэй джарвис',
  'эй джарвис',
  'джарвиз',
  'джарви',
  'джарвиса',
  'жарвис',
  'джарвес',
  'джервис',
  'джервиз',
  'ярвис',
  'чарвис',
  'червис',
  'джорвис',
  'дарвис'
]

export function getPresetWakeWords(agent: VoiceWakeAgentPreset): string[] {
  return agent === 'jarvis' ? [...JARVIS_PRESET_WAKE_WORDS] : [...ZIPPLY_PRESET_WAKE_WORDS]
}

export function getWakeAgentModelUrl(agent: VoiceWakeAgentPreset): string {
  return agent === 'zipply' ? './models/wakeword/zipply.onnx' : './models/wakeword/hey_jarvis.onnx'
}

export function getWakeAgentDisplayPhrase(agent: VoiceWakeAgentPreset): string {
  return agent === 'zipply' ? 'Hey Zipply' : 'Jarvis'
}

export function getWakeAgentGreeting(agent: VoiceWakeAgentPreset): string {
  return agent === 'zipply' ? 'Привет, я Zipply' : 'Привет, я Jarvis'
}

const ZIPPLY_PHONETIC_VARIANTS = [
  'zipply',
  'zippy',
  'zipli',
  'zibli',
  'zeppli',
  'zipley',
  'ziply',
  'sipley',
  'зипли',
  'зиппли',
  'зип ли',
  'зиплии',
  'зиплик',
  'зепли',
  'зеппли',
  'зипле',
  'зибли',
  'сипли',
  'сиппли',
  'цыпли',
  'ципли',
  'зибпли',
  'зипи',
  'джипли',
  'дипли',
  'цепли'
]

export function getDefaultVoiceWakePreferences(): VoiceWakePreferences {
  return {
    wakeAgent: 'zipply',
    sensitivity: 'balanced',
    language: 'auto',
    micGain: 1.0,
    wakeWords: [...DEFAULT_WAKE_WORDS],
    dictionaryWords: [],
    customWordsAssist: true,
    antiNoiseVerify: true,
    speakerVerifyEnabled: false,
    speakerVerifyThreshold: 0.42,
    continuedConversation: true,
    bargeInEnabled: true,
    soundCuesEnabled: true
  }
}

export function normalizeWordList(words: readonly string[], fallback: readonly string[] = []): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of words) {
    const cleaned = raw.trim().replace(/\s+/g, ' ')
    if (!cleaned) continue
    const key = cleaned.toLowerCase().replace(/ё/g, 'е')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
  }
  return out.length > 0 ? out : [...fallback]
}

/** Built-in wake words are detected by the dedicated model, not an STT prompt. */
export function getCustomWakeWords(
  wakeWords: readonly string[],
  wakeAgent: VoiceWakeAgentPreset = 'zipply'
): string[] {
  const builtInList = wakeAgent === 'jarvis' ? JARVIS_PRESET_WAKE_WORDS : ZIPPLY_PRESET_WAKE_WORDS
  const builtIn = new Set(builtInList.map(word => word.toLowerCase()))
  return normalizeWordList(wakeWords).filter(word => !builtIn.has(word.toLowerCase()))
}

export function loadVoiceWakePreferences(): VoiceWakePreferences {
  const defaults = getDefaultVoiceWakePreferences()
  if (typeof localStorage === 'undefined') return defaults
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<VoiceWakePreferences>
    const sensitivity: VoiceSensitivityPreset =
      parsed.sensitivity === 'strict' || parsed.sensitivity === 'balanced' || parsed.sensitivity === 'sensitive'
        ? parsed.sensitivity
        : defaults.sensitivity
    const parsedWakeWords = Array.isArray(parsed.wakeWords)
      ? normalizeWordList(parsed.wakeWords.filter((w): w is string => typeof w === 'string'))
      : []
    const wakeAgent: VoiceWakeAgentPreset =
      parsed.wakeAgent === 'zipply' || parsed.wakeAgent === 'jarvis'
        ? parsed.wakeAgent
        : parsedWakeWords.some((w) => /jarvis|джарвис/i.test(w))
          ? 'jarvis'
          : parsedWakeWords.some((w) => /zipply|зипли/i.test(w))
            ? 'zipply'
            : defaults.wakeAgent
    return {
      wakeAgent,
      sensitivity,
      language: parsed.language === 'ru' || parsed.language === 'en' ? parsed.language : 'auto',
      micGain:
        typeof parsed.micGain === 'number' && Number.isFinite(parsed.micGain)
          ? Math.max(0.5, Math.min(2.5, Math.round(parsed.micGain * 20) / 20))
          : defaults.micGain,
      wakeWords: parsedWakeWords.length > 0 ? parsedWakeWords : getPresetWakeWords(wakeAgent),
      dictionaryWords: Array.isArray(parsed.dictionaryWords)
        ? normalizeWordList(parsed.dictionaryWords.filter((w): w is string => typeof w === 'string'))
        : defaults.dictionaryWords,
      customWordsAssist:
        typeof parsed.customWordsAssist === 'boolean' ? parsed.customWordsAssist : defaults.customWordsAssist,
      antiNoiseVerify:
        typeof parsed.antiNoiseVerify === 'boolean' ? parsed.antiNoiseVerify : defaults.antiNoiseVerify,
      speakerVerifyEnabled:
        typeof parsed.speakerVerifyEnabled === 'boolean'
          ? parsed.speakerVerifyEnabled
          : defaults.speakerVerifyEnabled,
      speakerVerifyThreshold:
        typeof parsed.speakerVerifyThreshold === 'number' && Number.isFinite(parsed.speakerVerifyThreshold)
          ? Math.max(0.25, Math.min(0.75, parsed.speakerVerifyThreshold))
          : defaults.speakerVerifyThreshold,
      continuedConversation:
        typeof parsed.continuedConversation === 'boolean'
          ? parsed.continuedConversation
          : defaults.continuedConversation,
      bargeInEnabled:
        typeof parsed.bargeInEnabled === 'boolean' ? parsed.bargeInEnabled : defaults.bargeInEnabled,
      soundCuesEnabled:
        typeof parsed.soundCuesEnabled === 'boolean' ? parsed.soundCuesEnabled : defaults.soundCuesEnabled
    }
  } catch {
    return defaults
  }
}

export function saveVoiceWakePreferences(prefs: VoiceWakePreferences): VoiceWakePreferences {
  const wakeAgent: VoiceWakeAgentPreset = prefs.wakeAgent === 'zipply' ? 'zipply' : 'jarvis'
  const normalized: VoiceWakePreferences = {
    wakeAgent,
    sensitivity: prefs.sensitivity,
    language: prefs.language === 'ru' || prefs.language === 'en' ? prefs.language : 'auto',
    micGain:
      typeof prefs.micGain === 'number' && Number.isFinite(prefs.micGain)
        ? Math.max(0.5, Math.min(2.5, Math.round(prefs.micGain * 20) / 20))
        : 1.0,
    wakeWords: normalizeWordList(prefs.wakeWords, getPresetWakeWords(wakeAgent)),
    dictionaryWords: normalizeWordList(prefs.dictionaryWords),
    customWordsAssist: Boolean(prefs.customWordsAssist),
    antiNoiseVerify: Boolean(prefs.antiNoiseVerify),
    speakerVerifyEnabled: Boolean(prefs.speakerVerifyEnabled),
    speakerVerifyThreshold:
      typeof prefs.speakerVerifyThreshold === 'number' && Number.isFinite(prefs.speakerVerifyThreshold)
        ? Math.max(0.25, Math.min(0.75, prefs.speakerVerifyThreshold))
        : 0.42,
    continuedConversation: prefs.continuedConversation !== false,
    bargeInEnabled: prefs.bargeInEnabled !== false,
    soundCuesEnabled: prefs.soundCuesEnabled !== false
  }
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized))
    } catch {
      /* ignore storage errors */
    }
  }
  return normalized
}

export function getSensitivityParams(
  preset: VoiceSensitivityPreset,
  antiNoiseVerify = true
): SensitivityParams {
  const boost = antiNoiseVerify ? 0.02 : 0
  switch (preset) {
    case 'strict':
      return {
        threshold: 0.80 + boost,
        instantScoreThreshold: Infinity,
        minConsecutiveHits: 2,
        minRms: 0.004,
        minVadProb: 0.50,
        minActiveSpeechFrames: 2,
        noiseFloorMultiplier: 2.5
      }
    case 'sensitive':
      return {
        threshold: 0.56,
        instantScoreThreshold: Infinity,
        minConsecutiveHits: 2,
        minRms: 0.0015,
        minVadProb: 0.26,
        minActiveSpeechFrames: 1,
        noiseFloorMultiplier: 1.6
      }
    case 'balanced':
    default:
      return {
        threshold: 0.70 + boost,
        instantScoreThreshold: Infinity,
        minConsecutiveHits: 2,
        minRms: 0.0022,
        minVadProb: 0.35,
        minActiveSpeechFrames: 2,
        noiseFloorMultiplier: 1.9
      }
  }
}

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > 2) return 99
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const nextDiag = prev[j]
      prev[j] =
        a[i - 1] === b[j - 1]
          ? diag
          : 1 + Math.min(prev[j], prev[j - 1], diag)
      diag = nextDiag
    }
  }
  return prev[b.length]
}

const CYR_TO_LAT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u',
  ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: '', ы: 'y', ь: '', э: 'e',
  ю: 'yu', я: 'ya'
}

const LAT_DIGRAPHS_TO_CYR: Array<[RegExp, string]> = [
  [/shch/g, 'щ'], [/zh/g, 'ж'], [/ch/g, 'ч'], [/sh/g, 'ш'], [/ph/g, 'ф'],
  [/th/g, 'т'], [/qu/g, 'кв'], [/ck/g, 'к'], [/oo/g, 'у'], [/ee/g, 'и'],
  [/yu/g, 'ю'], [/ya/g, 'я'], [/ja/g, 'джа'], [/je/g, 'дже'], [/jo/g, 'джо'], [/ju/g, 'джу']
]

const LAT_TO_CYR: Record<string, string> = {
  a: 'а', b: 'б', c: 'к', d: 'д', e: 'е', f: 'ф', g: 'г', h: 'х', i: 'и', j: 'дж',
  k: 'к', l: 'л', m: 'м', n: 'н', o: 'о', p: 'п', q: 'к', r: 'р', s: 'с', t: 'т',
  u: 'у', v: 'в', w: 'в', x: 'кс', y: 'и', z: 'з'
}

export function transliterateWord(word: string): string[] {
  if (word.length < 4) return []
  const out: string[] = []
  if (/[а-я]/.test(word)) {
    const lat = Array.from(word, (ch) => CYR_TO_LAT[ch] ?? ch).join('')
    if (lat !== word && lat.length >= 3) out.push(lat)
    if (lat.includes('dzh')) {
      out.push(lat.replace(/dzh/g, 'j'))
    }
  }
  if (/[a-z]/.test(word)) {
    let cyr = word
    for (const [re, rep] of LAT_DIGRAPHS_TO_CYR) cyr = cyr.replace(re, rep)
    cyr = Array.from(cyr, (ch) => LAT_TO_CYR[ch] ?? ch).join('')
    if (cyr !== word && cyr.length >= 3) out.push(cyr)
  }
  return out
}

const LEADING_FILLER_PREFIXES = [
  'добрый день ',
  'добрый вечер ',
  'доброе утро ',
  'здравствуйте ',
  'здравствуй ',
  'пожалуйста ',
  'послушай ',
  'привет ',
  'слушай ',
  'смотри ',
  'короче ',
  'окей ',
  'хэй ',
  'хей ',
  'ок ',
  'эй ',
  'ну ',
  'так ',
  'а ',
  'и ',
  'эм ',
  'ээ ',
  'please ',
  'hello ',
  'listen ',
  'okay ',
  'hey ',
  'hi ',
  'ok ',
  'yo '
]

const SOLO_GREETING_TOKENS = new Set([
  'привет', 'здравствуй', 'здравствуйте', 'хай', 'хей', 'хэй', 'алло', 'окей', 'ок', 'да', 'ага', 'ну', 'эй', 'hey', 'hi', 'hello', 'ok', 'okay'
])

function stripLeadingFillers(text: string): string {
  let cur = text
  for (let pass = 0; pass < 3; pass++) {
    let stripped = false
    for (const prefix of LEADING_FILLER_PREFIXES) {
      if (cur.startsWith(prefix)) {
        cur = cur.slice(prefix.length).trim()
        stripped = true
        break
      }
    }
    if (!stripped) break
  }
  return cur
}

function addTargetVariant(
  targets: Array<{ display: string; phrase: string; allowFuzzy: boolean }>,
  seenPhrases: Set<string>,
  display: string,
  phrase: string,
  allowFuzzy = true
): void {
  if (!phrase || seenPhrases.has(phrase)) return
  seenPhrases.add(phrase)
  targets.push({ display, phrase, allowFuzzy })
}

/**
 * Checks whether an utterance starts with or invokes one of the user's configured
 * wake words (including Russian phonetic variants of "Zipply"), and extracts any
 * trailing command spoken in the same breath.
 */
const STRICT_ZIPPLY_VARIANTS = [
  'zipply',
  'zippy',
  'ziply',
  'зипли',
  'зиппли',
  'зип ли',
  'зепли',
  'зеппли',
  'зипи',
  'зиппи'
]

export function matchWakePhrase(
  transcript: string,
  wakeWords: readonly string[],
  options: { leadingOnly?: boolean; strictZipply?: boolean } = {}
): WakePhraseMatchResult {
  const cleanOriginal = transcript.trim()
  const norm = normalizeForMatch(cleanOriginal)
  if (!norm) {
    return { matched: false, matchedWord: '', commandText: '' }
  }

  const normalizedTargets: Array<{ display: string; phrase: string; allowFuzzy: boolean }> = []
  const seenPhrases = new Set<string>()
  let hasZipplyTarget = false
  let jarvisDisplay = ''

  for (const w of wakeWords) {
    const n = normalizeForMatch(w)
    if (!n) continue
    const display = w.trim()
    addTargetVariant(normalizedTargets, seenPhrases, display, n)
    if (n === 'zipply' || n === 'зипли' || n === 'hey zipply' || n === 'хей зипли' || n === 'хэй зипли') {
      hasZipplyTarget = true
    } else if (n === 'jarvis' || n === 'джарвис' || n === 'hey jarvis' || n === 'хей джарвис' || n === 'хэй джарвис') {
      if (!jarvisDisplay) jarvisDisplay = display
    } else if (!n.includes(' ')) {
      for (const alt of transliterateWord(n)) {
        addTargetVariant(normalizedTargets, seenPhrases, display, alt)
      }
    }
  }

  if (hasZipplyTarget) {
    const variants = options.strictZipply ? STRICT_ZIPPLY_VARIANTS : ZIPPLY_PHONETIC_VARIANTS
    for (const v of variants) {
      const fuzzy = v === 'zipply' || v === 'зипли'
      addTargetVariant(normalizedTargets, seenPhrases, 'Hey Zipply', `hey ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, 'Hey Zipply', `хей ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, 'Hey Zipply', `хэй ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, 'Hey Zipply', `эй ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, 'Привет Zipply', `привет ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, 'Zipply', v, fuzzy)
    }
  }

  if (jarvisDisplay) {
    for (const v of JARVIS_PHONETIC_VARIANTS) {
      const fuzzy = v === 'jarvis' || v === 'джарвис'
      addTargetVariant(normalizedTargets, seenPhrases, jarvisDisplay, `hey ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, jarvisDisplay, `хей ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, jarvisDisplay, `хэй ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, jarvisDisplay, `эй ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, jarvisDisplay, `привет ${v}`, false)
      addTargetVariant(normalizedTargets, seenPhrases, jarvisDisplay, v, fuzzy)
    }
  }

  const candidate = stripLeadingFillers(norm)
  const originalWords = Array.from(cleanOriginal.matchAll(/[a-zа-яё0-9]+/gi))
  const cleanCommand = (text: string): string => text.replace(/^[\s,!?;:—–-]+|[\s,!?;:—–-]+$/g, '')
  const afterWord = (index: number): string => {
    const word = originalWords[index]
    return word ? cleanCommand(cleanOriginal.slice((word.index ?? 0) + word[0].length)) : ''
  }
  const beforeWord = (index: number): string => {
    const word = originalWords[index]
    return word ? cleanCommand(cleanOriginal.slice(0, word.index)) : ''
  }
  const variantsToCheck = candidate && candidate !== norm ? [norm, candidate] : [norm]

  for (const textVariant of variantsToCheck) {
    for (const target of normalizedTargets) {
      if (textVariant === target.phrase || textVariant.startsWith(`${target.phrase} `)) {
        const prefixWords = textVariant === norm ? 0 : norm.split(' ').length - textVariant.split(' ').length
        const rest = afterWord(prefixWords + target.phrase.split(' ').length - 1)
        return { matched: true, matchedWord: target.display, commandText: rest }
      }
    }
  }

  if (options.leadingOnly) {
    return { matched: false, matchedWord: '', commandText: '' }
  }

  const words = (candidate || norm).split(' ').filter(Boolean)

  const matchesSingleToken = (token: string, phrase: string): boolean => {
    if (token === phrase) return true
    if (token.length >= 5 && phrase.length >= 5 && editDistance(token, phrase) <= 1) return true
    return false
  }

  // Allow wake word within the first 2 tokens of any-length sentence (e.g. "братан зипли открой...")
  // or anywhere in a short (<= 6 words) utterance without false-triggering on long body text.
  const maxScanIdx = words.length <= 6 ? words.length - 1 : Math.min(1, words.length - 1)
  for (let idx = 0; idx <= maxScanIdx; idx++) {
    const word = words[idx]
    for (const target of normalizedTargets) {
      if (target.phrase.includes(' ')) continue
      const isZipplyVariant =
        target.display.toLowerCase() === 'zipply' || target.phrase === 'зипли' || target.phrase === 'zipply'
      if (
        word === target.phrase ||
        (target.allowFuzzy && (!isZipplyVariant || !options.strictZipply) && matchesSingleToken(word, target.phrase))
      ) {
        const prefixWords = norm.split(' ').length - words.length
        const after = afterWord(prefixWords + idx)
        if (after) {
          return { matched: true, matchedWord: target.display, commandText: after }
        }
        const before = words.slice(0, idx)
        const commandBefore =
          before.length > 0 && !before.every((t) => SOLO_GREETING_TOKENS.has(t)) ? beforeWord(prefixWords + idx) : ''
        return { matched: true, matchedWord: target.display, commandText: commandBefore }
      }
    }
  }

  return { matched: false, matchedWord: '', commandText: '' }
}

const NON_SPEECH_STT_TAG_RE =
  /^[\s\[\]()*]+(?:кашель|кашляет|cough|coughing|смех|laugh|laughing|вздох|sigh|шум|noise|звук|sound|музыка|music|тишина|silence|blank[_\s]?audio|inaudible|unintelligible|applause|аплодисменты)[\s\[\]()*.,!]*$/i

const COUGH_OR_THROAT_CLEAR_RE =
  /^(?:кх+м*|кха+|кхе+|апчхи|тьфу|cough|ahem)[.!?,…\s]*$/i

const WHISPER_HALLUCINATION_RE =
  /^(?:thank\s+you\s+(?:very\s+much\s+)?for\s+watching|thanks\s+for\s+watching|please\s+subscribe|subscribe(?:\s+to\s+(?:our|my|the)\s+channel)?|subtitles?\s+by[\s\S]*|amara\.org|mbc\s+news|you|oh|uh+|um+|hm+|huh|ah+|eh+|mm+|субтитры\s+(?:делал|создавал|подготовил)[\s\S]*|редактор\s+субтитров[\s\S]*|продолжение\s+следует|спасибо\s+за\s+просмотр|подписывайтесь\s+на\s+канал|♪[\s\S]*)$/i

function hasRepeatedShortTokenLoop(trimmed: string): boolean {
  const words = trimmed
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (words.length < 3) return false
  const first = words[0]
  return first.length <= 4 && words.every((w) => w === first)
}

export function isLikelySttNoise(text: string): boolean {
  const trimmed = text.trim()
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return true
  if (NON_SPEECH_STT_TAG_RE.test(trimmed)) return true
  if (COUGH_OR_THROAT_CLEAR_RE.test(trimmed)) return true
  if (WHISPER_HALLUCINATION_RE.test(trimmed.replace(/[.!?,…\s]+$/g, ''))) return true
  return hasRepeatedShortTokenLoop(trimmed)
}

const BACKCHANNEL_TOKENS = new Set([
  'ага',
  'угу',
  'мгм',
  'ок',
  'окей',
  'да',
  'ну',
  'понятно',
  'ясно',
  'ладно',
  'yeah',
  'uh huh',
  'uh-huh',
  'mm hmm',
  'mm-hmm',
  'mhm',
  'okay',
  'ok',
  'right'
])

const FOLLOWUP_FAREWELL_PHRASES = new Set([
  'спасибо',
  'спасибо большое',
  'большое спасибо',
  'всё',
  'все',
  'достаточно',
  'пока',
  'пока пока',
  'до свидания',
  'до скорого',
  'до встречи',
  'увидимся',
  'бывай',
  'прощай',
  'спокойной ночи',
  'доброй ночи',
  'всего доброго',
  'всего хорошего',
  'счастливо',
  'отбой',
  'можешь идти',
  'можешь отдыхать',
  'иди отдыхай',
  'отдыхай',
  'свободен',
  'на этом все',
  'на сегодня все',
  'не надо',
  'ничего не надо',
  'всё понятно',
  'все понятно',
  'thanks',
  'thank you',
  'thats all',
  'that s all',
  'bye',
  'bye bye',
  'goodbye',
  'see you',
  'see you later',
  'good night',
  'goodnight',
  'farewell',
  'never mind',
  'nothing else'
])

const STANDALONE_FAREWELL_PHRASES = new Set([
  'пока',
  'пока пока',
  'до свидания',
  'до скорого',
  'до встречи',
  'увидимся',
  'бывай',
  'прощай',
  'спокойной ночи',
  'доброй ночи',
  'всего доброго',
  'всего хорошего',
  'счастливо',
  'отбой',
  'можешь идти',
  'можешь отдыхать',
  'иди отдыхай',
  'отдыхай',
  'свободен',
  'на этом все',
  'на сегодня все',
  'пока все',
  'bye',
  'bye bye',
  'goodbye',
  'see you',
  'see you later',
  'good night',
  'goodnight',
  'farewell'
])

const FAREWELL_EDGE_FILLERS = new Set([
  'ну',
  'ладно',
  'ок',
  'окей',
  'все',
  'всё',
  'давай',
  'спасибо',
  'пожалуйста',
  'эй',
  'зипли',
  'зиппли',
  'zipply',
  'джарвис',
  'jarvis',
  'ассистент',
  'assistant',
  'сэр',
  'sir',
  'please'
])

function stripFarewellEdges(norm: string): string {
  const words = norm.split(' ').filter(Boolean)
  let start = 0
  let end = words.length
  while (start < end && FAREWELL_EDGE_FILLERS.has(words[start])) start++
  while (end > start && FAREWELL_EDGE_FILLERS.has(words[end - 1])) end--
  return words.slice(start, end).join(' ')
}

export function isLikelyBackchannel(text: string): boolean {
  const norm = normalizeForMatch(text)
  if (!norm) return true
  if (BACKCHANNEL_TOKENS.has(norm)) return true
  const words = norm.split(' ').filter(Boolean)
  return words.length <= 2 && words.every((w) => BACKCHANNEL_TOKENS.has(w))
}

const CONTEXT_ACKNOWLEDGEMENT_WORDS = new Set([
  'понятно', 'понял', 'поняла', 'ясно', 'хорошо', 'ладно', 'окей', 'ок',
  'да', 'нет', 'давай', 'конечно', 'принял', 'принято', 'верно', 'точно',
  'ok', 'okay', 'yes', 'no', 'sure', 'got', 'it', 'understood', 'right'
])

export function isContextDependentAcknowledgement(text: string): boolean {
  const norm = normalizeForMatch(text)
  if (!norm) return false
  const words = norm.split(' ').filter(Boolean)
  if (words.length === 0 || words.length > 2) return false
  const nonFiller = words.filter((w) => w !== 'ну' && w !== 'а' && w !== 'да')
  const checkWords = nonFiller.length > 0 ? nonFiller : words
  return checkWords.every((w) => CONTEXT_ACKNOWLEDGEMENT_WORDS.has(w))
}

export function evaluateMicInputQuality(
  level: number,
  speechActive: boolean
): { label: string; state: 'idle' | 'quiet' | 'good' | 'loud' } {
  if (!speechActive && level < 0.08) {
    return { label: 'Скажите пару слов для проверки', state: 'idle' }
  }
  if (level > 0.88) {
    return { label: 'Слишком громко — убавьте микрофон', state: 'loud' }
  }
  if (level < 0.16) {
    return { label: 'Слышно тихо — прибавьте микрофон', state: 'quiet' }
  }
  return { label: 'Отлично слышно', state: 'good' }
}

export function isBareZipplyInvocation(matchedWord: string): boolean {
  const norm = normalizeForMatch(matchedWord)
  return norm === 'zipply' || norm === 'зипли'
}

export function isStandaloneFarewellCommand(text: string): boolean {
  const norm = normalizeForMatch(text)
  if (!norm) return false
  if (STANDALONE_FAREWELL_PHRASES.has(norm)) return true
  const stripped = stripFarewellEdges(norm)
  return stripped.length > 0 && STANDALONE_FAREWELL_PHRASES.has(stripped)
}

export function isFollowUpFarewell(text: string): boolean {
  const norm = normalizeForMatch(text)
  if (!norm) return false
  if (FOLLOWUP_FAREWELL_PHRASES.has(norm)) return true
  const stripped = stripFarewellEdges(norm)
  return stripped.length > 0 && FOLLOWUP_FAREWELL_PHRASES.has(stripped)
}

export function assistantReplyExpectsFollowUp(text: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  if (/[?？]\s*$/.test(clean)) return true
  return /(хотите|нужно ли|подсказать|продолжить|уточните|сделать это|помочь ещё|помочь еще|какой вариант|выбрать)\b/i.test(
    clean
  )
}

export function buildDictionaryPrompt(prefs: VoiceWakePreferences): string {
  const baseWords =
    prefs.wakeAgent === 'jarvis'
      ? [...prefs.wakeWords, ...prefs.dictionaryWords]
      : [...DEFAULT_WAKE_WORDS, ...prefs.wakeWords, ...prefs.dictionaryWords]
  const combined = normalizeWordList(baseWords)
  if (combined.length === 0) return ''
  return `${combined.join(', ')}.`
}

/**
 * Builds a compact wake-only prompt (max 10 terms) scoped to the active wakeAgent
 * so wake verification probes are not diluted by unrelated dictionary terms.
 */
export function buildWakeDetectionPrompt(prefs: VoiceWakePreferences): string {
  const presetWords = getPresetWakeWords(prefs.wakeAgent)
  const zipplyPresetSet = new Set(
    [...DEFAULT_WAKE_WORDS, ...ZIPPLY_PRESET_WAKE_WORDS].map((w) => w.toLowerCase())
  )
  const ownWakeWords =
    prefs.wakeAgent === 'jarvis'
      ? prefs.wakeWords.filter((w) => !zipplyPresetSet.has(w.trim().toLowerCase()))
      : prefs.wakeWords
  const combined = normalizeWordList([...ownWakeWords, ...presetWords]).slice(0, 10)
  if (combined.length === 0) return ''
  return `${combined.join(', ')}.`
}

/**
 * Checks whether a non-matching transcript is clearly unrelated multi-word speech
 * (e.g. "привет как дела", "просто разговор") rather than a short slightly-misspelled wake word.
 */
export function isUnrelatedMultiWordTranscript(
  transcript: string,
  wakeWords: readonly string[]
): boolean {
  const norm = normalizeForMatch(transcript)
  if (!norm) return false
  const words = norm.split(' ').filter(Boolean)
  if (words.length < 2) return false
  if (words.length >= 3) return true
  const nonGreeting = words.filter((w) => !SOLO_GREETING_TOKENS.has(w))
  if (nonGreeting.length < 2) return false
  const targetTokens = new Set<string>()
  for (const raw of wakeWords) {
    for (const part of normalizeForMatch(raw).split(' ')) {
      if (part.length >= 4 && !SOLO_GREETING_TOKENS.has(part)) targetTokens.add(part)
    }
  }
  for (const w of nonGreeting) {
    if (w.length < 4) continue
    for (const target of targetTokens) {
      if (editDistance(w, target) <= 2) return false
    }
  }
  return true
}

const HESITATION_FILLER_TOKENS = new Set([
  'э', 'ээ', 'эээ', 'эм', 'эмм', 'м', 'мм', 'ммм', 'а', 'аа', 'ааа',
  'ну', 'так', 'вот', 'короче', 'типа', 'значит', 'кхм', 'хм', 'хмм',
  'слушай', 'погоди', 'подожди', 'секунду', 'минуту',
  'uh', 'uhh', 'um', 'umm', 'er', 'erm', 'hmm', 'hm', 'well', 'like', 'so', 'wait'
])

const TRAILING_CONNECTOR_TOKENS = new Set([
  'и', 'а', 'но', 'или', 'да', 'что', 'чтобы', 'чтоб', 'если', 'когда', 'где', 'куда',
  'откуда', 'почему', 'зачем', 'как', 'какой', 'какая', 'какое', 'какие', 'который',
  'в', 'во', 'на', 'по', 'за', 'к', 'ко', 'с', 'со', 'от', 'до', 'из', 'у', 'о', 'об',
  'про', 'для', 'без', 'при', 'через', 'между', 'под', 'над', 'перед', 'после',
  'and', 'or', 'but', 'so', 'because', 'if', 'when', 'where', 'that', 'which',
  'to', 'for', 'with', 'without', 'in', 'on', 'at', 'of', 'from', 'about', 'into'
])

const TRAILING_MULTI_CONNECTORS = [
  'потому что', 'так как', 'из за', 'для того чтобы', 'как бы', 'то есть', 'в общем', 'you know'
]

const SELF_TALK_EXCLAMATIONS = new Set([
  'блин', 'черт', 'чёрт', 'ого', 'вау', 'ой', 'упс', 'круто', 'класс', 'норм',
  'пофиг', 'ладно', 'да уж', 'ну да', 'ничего себе', 'прикольно', 'понятно',
  'wow', 'oops', 'nice', 'cool', 'oh', 'damn', 'shoot'
])

const QUESTION_OR_COMMAND_HINT_RE =
  /(?:\?|^(?:кто|что|где|когда|почему|зачем|как|сколько|какой|какая|какое|какие|можно|подскажи|объясни|расскажи|скажи|открой|найди|поищи|покажи|сделай|включи|выключи|запусти|закрой|напиши|прочитай|проверь|посчитай|переведи|удали|создай|добавь|поставь|давай|продолжай|подробнее|what|who|where|when|why|how|can|could|tell|open|find|search|show|make|run|check|translate)\b)/i

export interface TurnCompletenessResult {
  complete: boolean
  reason: 'hesitation' | 'trailing_connector' | 'complete'
}

/**
 * Evaluates whether a partial or paused transcript is linguistically unfinished
 * (hesitation fillers or trailing conjunctions/prepositions) so the recorder should wait longer.
 */
export function assessTranscriptTurnCompleteness(text: string): TurnCompletenessResult {
  const trimmed = text.trim()
  if (!trimmed) return { complete: false, reason: 'hesitation' }

  const norm = normalizeForMatch(trimmed)
  if (!norm) return { complete: false, reason: 'hesitation' }

  const words = norm.split(' ').filter(Boolean)
  if (words.length === 0) return { complete: false, reason: 'hesitation' }

  if (words.every((w) => HESITATION_FILLER_TOKENS.has(w))) {
    return { complete: false, reason: 'hesitation' }
  }

  for (const phrase of TRAILING_MULTI_CONNECTORS) {
    if (norm === phrase || norm.endsWith(` ${phrase}`)) {
      return { complete: false, reason: 'trailing_connector' }
    }
  }

  const lastWord = words[words.length - 1]
  if (TRAILING_CONNECTOR_TOKENS.has(lastWord) || HESITATION_FILLER_TOKENS.has(lastWord)) {
    return { complete: false, reason: 'trailing_connector' }
  }

  if (/(?:\.\.\.|…|[,—-])\s*$/.test(trimmed)) {
    return { complete: false, reason: 'trailing_connector' }
  }

  return { complete: true, reason: 'complete' }
}

/**
 * Decides when Zipply should stay silent instead of replying to ambient muttering,
 * hesitation fillers, backchannels, or self-talk.
 */
export function shouldIgnoreTranscriptAsSelfTalkOrNoise(
  text: string,
  opts: { isFollowUp: boolean; hasWakePrefix: boolean }
): boolean {
  const trimmed = text.trim()
  if (!trimmed || isLikelySttNoise(trimmed)) return true

  const norm = normalizeForMatch(trimmed)
  if (!norm) return true
  const words = norm.split(' ').filter(Boolean)
  if (words.length === 0) return true

  // Pure filler sounds ("эээ", "ммм", "ну типа") should never trigger an LLM answer
  if (words.every((w) => HESITATION_FILLER_TOKENS.has(w))) {
    return true
  }

  if (opts.isFollowUp) {
    if (isLikelyBackchannel(trimmed)) return true
    if (!QUESTION_OR_COMMAND_HINT_RE.test(trimmed)) {
      if (SELF_TALK_EXCLAMATIONS.has(norm)) return true
      if (words.length === 1 && words[0].length <= 4 && !/^\d+$/.test(words[0])) {
        return true
      }
    }
  }

  return false
}
