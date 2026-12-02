import { rollText } from './text-reel'

const plurals = new Intl.PluralRules('ru')

function actionWord(value: number): string {
  const category = plurals.select(value)
  if (category === 'one') return 'действие'
  return category === 'few' ? 'действия' : 'действий'
}

export function createActivityCounter(): {
  element: HTMLSpanElement
  setCount: (value: number) => void
} {
  const element = document.createElement('span')
  element.className = 'activity-counter'
  const reels = document.createElement('span')
  reels.className = 'activity-counter-reels'
  reels.ariaHidden = 'true'
  const label = document.createElement('span')
  label.ariaHidden = 'true'
  const description = document.createElement('span')
  description.className = 'activity-counter-description'
  element.append(reels, label, description)

  let displayed = ''

  const setCount = (value: number): void => {
    const next = String(value)
    if (next === displayed) return

    element.hidden = value === 0
    const previous = displayed && displayed.slice(-next.length).padStart(next.length, ' ')
    reels.replaceChildren(...Array.from(next, (digit, index) => {
      const reel = document.createElement('span')
      reel.className = 'text-reel activity-counter-reel'
      rollText(reel, digit, previous[index] ?? '')
      return reel
    }))

    const word = actionWord(value)
    label.textContent = word
    description.textContent = `${next} ${word}`
    displayed = next
  }

  setCount(0)
  return { element, setCount }
}
