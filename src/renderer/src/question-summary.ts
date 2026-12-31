/** Both the live card and the read-only transcript use the same pairs. */
export function questionSummaryRow(prompt: string, answer: string, fallback: string): HTMLDivElement {
  const row = document.createElement('div')
  row.className = 'question-summary-item'
  const question = document.createElement('p')
  question.className = 'question-summary-prompt'
  question.textContent = prompt
  const response = document.createElement('p')
  response.className = 'question-summary-answer'
  if (!answer) response.dataset.empty = 'true'
  response.textContent = answer || fallback
  row.append(question, response)
  return row
}
