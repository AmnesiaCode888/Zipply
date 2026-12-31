import { reducedMotion } from './motion-preference'
import type { QuestionRequest, QuestionAnswer, QuestionItem } from '../../shared/agentEvents'
import { anchorChatFeedScroll } from './chat-scroll-anchor'
import { recordDecision, type ReplyResult } from './services/interactionReply'
import { focusAfterAnswer } from './interaction-focus'
import { controlIcon } from './control-icon'

const answerLimit = 4000
let nextQuestionBodyId = 1

export interface QuestionCardController {
  element: HTMLDivElement
  cancel: () => void
}

export function createQuestionCard(
  questionId: string,
  request: QuestionRequest,
  onAnswer: (answer: QuestionAnswer) => Promise<ReplyResult>,
  onChange?: () => void
): QuestionCardController {
  const isBatch = 'questions' in request
  const items: QuestionItem[] = isBatch ? request.questions : [request]
  const selections = new Array<string>(items.length).fill('')

  const card = document.createElement('div')
  card.className = 'approval-card question-card'
  card.dataset.status = 'pending'
  card.dataset.questionId = questionId
  const snapshot = (status: string, pending = false, answered = false): void => recordDecision(card, {
    type: 'question', id: questionId, status, pending, title: items.length > 1 ? 'Уточнения' : 'Уточнение',
    answers: items.map((item, index) => ({ prompt: item.question, answer: answered ? selections[index].trim() : '' }))
  })
  snapshot('Ожидает ответа', true)

  const header = document.createElement('button')
  header.type = 'button'
  header.className = 'approval-card-header question-card-toggle'
  header.disabled = true
  header.hidden = true

  const icon = document.createElement('span')
  icon.className = 'ui-icon pack-icon icon-thinking approval-card-icon'
  icon.ariaHidden = 'true'

  const title = document.createElement('span')
  title.className = 'approval-card-title'
  title.textContent = items.length > 1 ? 'Уточните детали' : 'Уточнение'

  const statusBadge = document.createElement('span')
  statusBadge.className = 'approval-card-status'
  statusBadge.setAttribute('role', 'status')

  const chevron = document.createElement('span')
  chevron.className = 'ui-icon pack-icon icon-chevron question-card-chevron'
  chevron.ariaHidden = 'true'
  chevron.hidden = true

  header.append(icon, title, chevron)

  const bodyWrap = document.createElement('div')
  bodyWrap.className = 'question-card-collapse'
  bodyWrap.id = `question-card-body-${nextQuestionBodyId++}`

  const bodyInner = document.createElement('div')
  bodyInner.className = 'question-card-collapse-inner'

  const body = document.createElement('div')
  body.className = 'approval-card-body question-card-body'

  const allControls: Array<HTMLButtonElement | HTMLInputElement> = []
  let resolved = false
  let sending = false
  const warning = document.createElement('div')
  warning.role = 'alert'
  warning.className = 'decision-error'
  let collapseAnimation: Animation | undefined
  let collapseTargetHeight = 0

  const isExpanded = (): boolean => card.dataset.expanded === 'true'

  const resizeBody = (from: number, to: number): Animation | undefined => {
    if (Math.abs(to - collapseTargetHeight) < 0.5 && collapseAnimation) return collapseAnimation
    collapseAnimation?.cancel()
    collapseAnimation = undefined
    collapseTargetHeight = to
    if (!bodyWrap.isConnected || document.hidden || reducedMotion.matches || Math.abs(to - from) < 0.5) return undefined

    const animation = bodyWrap.animate([{ blockSize: `${from}px` }, { blockSize: `${to}px` }], {
      duration: 170,
      easing: 'cubic-bezier(0.42, 0, 0.58, 1)'
    })
    collapseAnimation = animation
    animation.addEventListener('finish', () => {
      if (collapseAnimation === animation) collapseAnimation = undefined
    }, { once: true })
    return animation
  }

  const setExpanded = (expanded: boolean, from = bodyWrap.getBoundingClientRect().height): Animation | undefined => {
    card.dataset.expanded = String(expanded)
    header.setAttribute('aria-expanded', String(expanded))
    bodyWrap.inert = !expanded
    return resizeBody(from, expanded ? bodyInner.getBoundingClientRect().height : 0)
  }

  const renderCompletedSummary = (state: 'answered' | 'cancelled', summaryLabel: string): void => {
    const summaryRows = items.map((item, qIdx) => {
      const row = document.createElement('div')
      row.className = 'question-summary-item'

      const prompt = document.createElement('div')
      prompt.className = 'approval-card-command question-summary-prompt'
      prompt.textContent = item.question

      const answerEl = document.createElement('div')
      answerEl.className = 'question-summary-answer'
      const chosen = state === 'answered' ? selections[qIdx]?.trim() : ''
      if (chosen) {
        answerEl.textContent = chosen
      } else {
        answerEl.dataset.empty = 'true'
        answerEl.textContent = state === 'cancelled' ? summaryLabel : 'Не указано'
      }

      row.append(prompt, answerEl)
      return row
    })
    body.classList.add('question-card-summary')
    body.replaceChildren(...summaryRows)
  }

  const completeCard = (state: 'answered' | 'cancelled', summaryLabel: string): void => {
    if (resolved) return
    resolved = true
    sending = false
    card.ariaBusy = 'false'
    const from = bodyWrap.getBoundingClientRect().height
    card.dataset.status = state
    for (const ctrl of allControls) ctrl.disabled = true
    renderCompletedSummary(state, summaryLabel)
    header.insertBefore(statusBadge, chevron)
    statusBadge.textContent = summaryLabel
    statusBadge.title = summaryLabel
    header.disabled = false
    header.hidden = false
    header.setAttribute('aria-controls', bodyWrap.id)
    chevron.hidden = false
    // The summary header replaces part of the pending body when the card closes.
    setExpanded(false, Math.max(0, from - header.getBoundingClientRect().height))
    snapshot(summaryLabel, false, state === 'answered')
    onChange?.()
  }

  const invalid = (val: string): boolean => !val.trim() || val.length > answerLimit
  async function finishWith(state: 'answered' | 'cancelled', payload: QuestionAnswer, summaryLabel: string): Promise<void> {
    if (resolved || sending || !card.isConnected || state === 'answered' && selections.some(invalid)) return
    const focus = focusAfterAnswer(card)
    sending = true
    card.ariaBusy = 'true'
    for (const ctrl of allControls) ctrl.disabled = true
    statusBadge.textContent = 'Отправляем…'
    warning.textContent = ''
    const result = await onAnswer(payload)
    if (resolved) return
    sending = false
    card.ariaBusy = 'false'
    card.dataset.delivery = result.state
    if (result.state === 'failed') {
      warning.textContent = result.message || 'Не удалось отправить ответ. Попробуйте ещё раз.'
      statusBadge.textContent = ''
      for (const ctrl of allControls) ctrl.disabled = false
      syncSubmitState()
      focus(submitBtn.disabled ? skipBtn : submitBtn)
      return
    }
    if (result.state === 'expired') completeCard('cancelled', 'Запрос уже закрыт')
    else completeCard(state, summaryLabel)
    focus()
  }

  header.addEventListener('click', () => {
    if (!resolved) return
    anchorChatFeedScroll(header, () => setExpanded(!isExpanded()))
  })

  const syncSubmitState = (): void => {
    submitBtn.disabled = resolved || sending || selections.some(invalid)
  }

  const skipBtn = document.createElement('button')
  skipBtn.type = 'button'
  skipBtn.className = 'approval-btn approval-btn-reject'
  skipBtn.textContent = 'Пропустить'
  skipBtn.addEventListener('click', () => finishWith('cancelled', null, 'Пропущено'))

  const submitBtn = document.createElement('button')
  submitBtn.type = 'button'
  submitBtn.className = 'approval-btn approval-btn-approve'
  submitBtn.ariaLabel = items.length > 1 ? 'Отправить ответы' : 'Ответить'
  submitBtn.title = submitBtn.ariaLabel
  submitBtn.append(controlIcon('send'))
  submitBtn.disabled = true
  allControls.push(skipBtn, submitBtn)

  const submitAnswers = (): void => {
    const answers = selections.map(value => value.trim())
    void finishWith('answered', isBatch ? answers : answers[0], isBatch ? 'Отправлено' : answers[0])
  }
  submitBtn.addEventListener('click', submitAnswers)

  items.forEach((item, qIdx) => {
    const block = document.createElement('div')
    block.className = 'question-item'
    block.role = 'group'

    const heading = document.createElement('div')
    heading.className = 'question-item-heading'
    const qText = document.createElement('div')
    qText.className = 'approval-card-command question-item-prompt'
    qText.id = bodyWrap.id + '-prompt-' + qIdx
    block.setAttribute('aria-labelledby', qText.id)
    qText.textContent = item.question
    heading.append(qText)
    if (qIdx === 0) heading.append(statusBadge, skipBtn)
    block.append(heading)

    const optRow = document.createElement('div')
    optRow.className = 'question-options'
    const optBtns: HTMLButtonElement[] = []

    const customInput = document.createElement('input')
    customInput.type = 'text'
    customInput.className = 'question-custom-input'
    customInput.placeholder = 'Свой вариант…'
    customInput.ariaLabel = `Свой ответ на «${item.question}»`
    const limit = document.createElement('span')
    limit.className = 'question-limit'
    limit.role = 'status'
    limit.id = bodyWrap.id + '-limit-' + qIdx
    customInput.setAttribute('aria-describedby', limit.id)

    const setSelection = (val: string, chosenBtn?: HTMLButtonElement): void => {
      if (sending || resolved) return
      warning.textContent = ''
      customInput.ariaInvalid = String(val.length > answerLimit)
      limit.textContent = val.length > answerLimit ? 'Сократите ответ на ' + (val.length - answerLimit) +
        ' симв. Допустимо до 4000.' : val.length >= 3900 ? val.length + ' / 4000' : ''
      selections[qIdx] = val
      for (const button of optBtns) button.ariaPressed = String(button === chosenBtn)
      if (chosenBtn) customInput.value = ''
      syncSubmitState()
    }

    for (const [index, optionText] of item.options.entries()) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'question-option-btn'
      btn.ariaPressed = 'false'
      const marker = document.createElement('span')
      marker.className = 'question-option-marker'
      marker.ariaHidden = 'true'
      marker.dataset.number = String(index + 1)
      marker.append(controlIcon('complete'))
      btn.append(marker, optionText)
      if (items.length === 1) btn.append(controlIcon('arrow-right'))
      btn.addEventListener('click', () => {
        if (resolved || sending) return
        setSelection(optionText, btn)
        submitAnswers()
      })
      optBtns.push(btn)
      allControls.push(btn)
      optRow.append(btn)
    }

    customInput.addEventListener('input', () => {
      setSelection(customInput.value)
    })
    customInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.repeat && !event.isComposing && event.keyCode !== 229 && customInput.value.trim()) {
        event.preventDefault()
        submitAnswers()
      }
    })
    allControls.push(customInput)
    const answer = document.createElement('div')
    answer.className = 'question-answer'
    answer.append(customInput)
    if (qIdx === items.length - 1) answer.append(submitBtn)
    block.append(optRow, answer, limit)
    body.append(block)
  })

  bodyInner.append(body, warning)
  bodyWrap.append(bodyInner)
  card.append(header, bodyWrap)
  return {
    element: card,
    cancel: () => {
      warning.textContent = ''
      completeCard('cancelled', 'Отменено')
    }
  }
}
