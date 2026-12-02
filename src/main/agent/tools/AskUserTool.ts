import type { QuestionAnswer, QuestionItem, QuestionRequest } from '../../../shared/agentEvents'
import type { Blackboard } from '../core/Blackboard'
import {
  ToolBase,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult
} from '../core/ToolBase'
import { parseToolArgs } from './fs/fsShared'

type AskUserFn = (question: QuestionRequest) => Promise<QuestionAnswer>

function normalizeQuestionItem(raw: unknown): QuestionItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const question = typeof rec.question === 'string' ? rec.question.trim() : ''
  if (!question) return null
  const rawOptions = Array.isArray(rec.options)
    ? rec.options.filter((item): item is string => typeof item === 'string').map(s => s.trim()).filter(Boolean)
    : []
  if (rawOptions.length < 2 || rawOptions.length > 5) return null
  return { question, options: rawOptions }
}

/**
 * AskUserTool (`ask_user`) — asks the user 1 concise clarifying question (with 2-4 clickable options)
 * or a compact batch of up to 3 questions without halting execution.
 */
export class AskUserTool extends ToolBase {
  get name(): string {
    return 'ask_user'
  }

  get description(): string {
    return 'Ask the user a concise clarifying question with 2-4 ready options (only when ambiguity truly changes implementation).'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      question: {
        type: 'string',
        description: 'Clarifying question (for single-question mode).'
      },
      options: {
        type: 'array',
        description: '2-4 short answer choices for single question.',
        items: { type: 'string' }
      },
      questions: {
        type: 'array',
        description: 'Batch of 1-3 questions { question, options[] }.',
        items: {
          type: 'object',
          properties: {
            question: { type: 'string' },
            options: { type: 'array', items: { type: 'string' } }
          },
          required: ['question', 'options']
        }
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'meta',
      mutates: false,
      parallelSafe: false,
      cacheable: false,
      skipApproval: true
    }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const q = typeof args.question === 'string'
      ? args.question.trim()
      : Array.isArray(args.questions) && typeof (args.questions[0] as { question?: unknown } | undefined)?.question === 'string'
        ? String((args.questions[0] as { question: string }).question).trim()
        : ''
    const shortQ = q.length > 48 ? `${q.slice(0, 47)}…` : q
    return {
      label: 'Уточняю у пользователя',
      ...(shortQ ? { targetName: shortQ } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы ask_user должны быть JSON-объектом.'
    if (args.questions !== undefined) {
      if (!Array.isArray(args.questions) || args.questions.length === 0 || args.questions.length > 3) {
        return 'Ошибка: questions должен быть массивом из 1–3 объектов { question, options }.'
      }
      for (const item of args.questions) {
        if (!normalizeQuestionItem(item)) {
          return 'Ошибка: каждый вопрос должен содержать непустое поле question и 2–5 вариантов options.'
        }
      }
      return null
    }
    if (!normalizeQuestionItem({ question: args.question, options: args.options })) {
      return 'Ошибка: укажите question и 2–5 вариантов options (либо массив questions).'
    }
    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard): Promise<ToolResult> {
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      return { formattedContent: valErr || 'Ошибка параметров ask_user.', error: true }
    }

    const config = blackboard.getArtifact<{ askUser?: AskUserFn }>('config')
    if (typeof config?.askUser !== 'function') {
      return {
        formattedContent: 'Интерактивный ввод недоступен в текущем окружении; выберите разумный вариант по умолчанию или спросите в итоговом ответе.',
        error: true
      }
    }

    let request: QuestionRequest
    if (Array.isArray(args.questions)) {
      const normalized = args.questions.map(normalizeQuestionItem).filter((q): q is QuestionItem => Boolean(q))
      request = normalized.length === 1 ? normalized[0] : { questions: normalized }
    } else {
      request = normalizeQuestionItem({ question: args.question, options: args.options })!
    }

    const answer = await config.askUser(request)
    if (answer === null) {
      return {
        formattedContent: 'Пользователь пропустил или отменил вопрос.',
        error: true
      }
    }

    if ('questions' in request) {
      const answers = Array.isArray(answer) ? answer : [String(answer)]
      const lines = request.questions.map((item, idx) => `- ${item.question} → ${answers[idx] ?? '(нет ответа)'}`)
      return {
        formattedContent: `Ответы пользователя:\n${lines.join('\n')}`,
        success: true,
        data: { toolIcon: 'thinking', answer: answers }
      }
    }

    const reply = Array.isArray(answer) ? answer.join(', ') : answer
    return {
      formattedContent: `Ответ пользователя на вопрос «${request.question}»: ${reply}`,
      success: true,
      data: { toolIcon: 'thinking', answer: reply }
    }
  }
}
