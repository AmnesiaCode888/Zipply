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
  const languages = document.createElement('label')
  languages.className = 'settings-row dictation-language'
  languages.append('Язык диктовки')
  const languageSelect = document.createElement('select')
  languageSelect.setAttribute('aria-label', 'Язык диктовки')
  for (const [code, label] of Object.entries(DICTATION_LANGUAGES)) {
    const option = document.createElement('option')
    option.value = code
    option.textContent = label
    languageSelect.append(option)
  }
  languageSelect.addEventListener('change', () => choose(languageSelect.value as DictationLanguage))
  languages.append(selectWithIcon(languageSelect))

  const polish = document.createElement('label')
  polish.className = 'settings-row dictation-polish'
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
    languageSelect.value = dictationLanguage()
    toggle.checked = polishEnabled()
  }

  function choose(code: DictationLanguage) {
    localStorage.setItem(languageKey, code)
    sync()
    onChange(code)
  }

  sync()
  return { languages, polish, sync, lock(locked: boolean) {
    languageSelect.disabled = locked
  } }
}
