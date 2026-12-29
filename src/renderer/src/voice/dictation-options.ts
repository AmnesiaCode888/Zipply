import { selectWithIcon } from '../control-icon'
import { DICTATION_LANGUAGES, isRecognitionLanguage, supportsLanguage, type DictationLanguage } from '../../../shared/wakeWord'
import type { LocalSttModelCatalogEntry } from '../../../shared/localSttModels'

const languageKey = 'zipply:dictation-language'
const polishKey = 'zipply:dictation-polish'

export function dictationLanguage(): DictationLanguage {
  const value = localStorage.getItem(languageKey)
  return value === 'auto' || isRecognitionLanguage(value) ? value : 'ru'
}

export function polishEnabled(): boolean {
  return localStorage.getItem(polishKey) !== 'off'
}

export function rankedModels<T extends LocalSttModelCatalogEntry>(models: readonly T[], language: DictationLanguage): T[] {
  const first = language === 'ru' ? 'gigaam-v4' : 'faster-whisper-large-v3-turbo'
  return models.filter(m => supportsLanguage(m.id, language))
    .sort((a, b) => Number(b.id === first) - Number(a.id === first))
    .map((model, index) => ({ ...model, recommended: index === 0 }))
}

export function dictationOptions(onChange: (language: DictationLanguage) => void) {
  const languages = document.createElement('div')
  languages.className = 'dictation-languages'
  const other = document.createElement('select')
  other.setAttribute('aria-label', 'Другие языки')
  const buttons = (['ru', 'en'] as const).map(code => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = DICTATION_LANGUAGES[code]
    button.addEventListener('click', () => choose(code))
    languages.append(button)
    return button
  })
  for (const [code, label] of Object.entries({ other: 'Другие языки', ...DICTATION_LANGUAGES })) {
    if (code === 'ru' || code === 'en') continue
    const option = document.createElement('option')
    option.value = code
    option.disabled = code === 'other'
    option.textContent = label
    other.append(option)
  }
  other.addEventListener('change', () => choose(other.value as DictationLanguage))
  languages.append(selectWithIcon(other))

  const polish = document.createElement('label')
  polish.className = 'dictation-polish'
  const toggle = document.createElement('input')
  toggle.type = 'checkbox'
  toggle.addEventListener('change', () => localStorage.setItem(polishKey, toggle.checked ? 'on' : 'off'))
  const copy = document.createElement('span')
  copy.textContent = 'Исправлять текст с помощью ИИ'
  const hint = document.createElement('small')
  const undo = document.documentElement.dataset.platform === 'darwin' ? '⌘Z' : 'Ctrl+Z'
  hint.textContent = `Текст получит ваш ИИ-провайдер. ${undo} вернёт исходную расшифровку.`
  copy.append(hint)
  polish.append(copy, toggle)

  function sync() {
    const lang = dictationLanguage()
    buttons[0].setAttribute('aria-pressed', String(lang === 'ru'))
    buttons[1].setAttribute('aria-pressed', String(lang === 'en'))
    other.value = lang === 'ru' || lang === 'en' ? 'other' : lang
    other.dataset.active = String(other.value !== 'other')
    toggle.checked = polishEnabled()
  }

  function choose(code: DictationLanguage) {
    localStorage.setItem(languageKey, code)
    sync()
    onChange(code)
  }

  sync()
  return { languages, polish, sync, lock(locked: boolean) {
    for (const control of [...buttons, other]) control.disabled = locked
  } }
}
