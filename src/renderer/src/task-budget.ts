const key = 'zipply.taskBudgetCents'
export const TASK_BUDGET_CHANGED = 'zipply:task-budget-changed'

export function taskBudgetCents(): number | null {
  const saved = localStorage.getItem(key)
  if (saved === null) return null
  // Invalid legacy settings must not silently disable a spending limit.
  const cents = Number(saved)
  return Number.isInteger(cents) && cents >= 1 && cents <= 1000 ? cents : 100
}

export function taskBudgetNano(): number | null {
  const cents = taskBudgetCents()
  return cents === null ? null : cents * 1e7
}

export function mountTaskBudget(panel: HTMLElement): void {
  const field = panel.querySelector<HTMLInputElement>('#settings-task-budget')
  const reset = panel.querySelector<HTMLButtonElement>('#settings-task-budget-reset')
  if (!field || !reset) return
  const display = () => {
    const cents = taskBudgetCents()
    field.value = cents === null ? '' : (cents / 100).toFixed(2)
    field.required = cents !== null
    reset.hidden = cents === null
  }
  const commit = (cents: number | null) => {
    if (cents === null) localStorage.removeItem(key)
    else localStorage.setItem(key, String(cents))
    display()
    window.dispatchEvent(new Event(TASK_BUDGET_CHANGED))
  }
  display()
  field.onchange = () => {
    if (field.reportValidity() && field.value !== '') commit(Math.round(field.valueAsNumber * 100))
    else display()
  }
  reset.onclick = () => commit(null)
}
