const key = 'zipply.taskBudgetCents'
export function taskBudgetCents(): number {
  const cents = Number(localStorage.getItem(key))
  return Number.isInteger(cents) && cents >= 1 && cents <= 1000 ? cents : 100
}

export function mountTaskBudget(panel: HTMLElement): void {
  const field = panel.querySelector<HTMLInputElement>('#settings-task-budget')
  if (!field) return
  const display = () => { field.value = (taskBudgetCents()/100).toFixed(2) }
  display()
  field.onchange = () => {
    if (field.checkValidity()) localStorage.setItem(key, String(Math.round(field.valueAsNumber * 100)))
    else field.reportValidity()
    display()
  }
}
