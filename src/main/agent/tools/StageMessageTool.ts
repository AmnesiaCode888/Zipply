import type { Blackboard } from '../core/Blackboard'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'

export type StageMessageAction = 'start' | 'finish'

export interface StageControlPayload {
  action: StageMessageAction
  message: string
  previousResult?: string
}

const MAX_STAGE_TEXT_LENGTH = 500

function normalizeStageText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/gu, ' ').trim()
}

function parseStageArgs(argumentsJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(argumentsJson)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * StageMessageTool — primary Zipply V2 tool that lets the model open, update,
 * and rewrite visible stage messages without rendering itself as an inner tool action.
 */
export class StageMessageTool extends ToolBase {
  get name(): string {
    return 'stage_message'
  }

  get description(): string {
    return 'Open or switch a user-visible work phase for upcoming tool calls; keep tool rounds free of separate chat text.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      action: {
        type: 'string',
        description: 'start = open/switch phase; finish = close phase.',
        enum: ['start', 'finish'],
        required: true
      },
      message: {
        type: 'string',
        description: 'Brief phase text (1 sentence, <= 500 chars).',
        minLength: 1,
        maxLength: MAX_STAGE_TEXT_LENGTH,
        required: true
      },
      previous_result: {
        type: 'string',
        description: 'Outcome of previous phase on start.',
        maxLength: MAX_STAGE_TEXT_LENGTH
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'meta',
      mutates: false,
      parallelSafe: false,
      cacheable: false,
      skipApproval: true,
      hideFromActivity: true
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseStageArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы stage_message должны быть JSON-объектом.'
    if (args.action !== 'start' && args.action !== 'finish') {
      return 'Ошибка: поле action должно быть "start" или "finish".'
    }
    const message = normalizeStageText(args.message)
    if (!message) {
      return 'Ошибка: поле message не должно быть пустым.'
    }
    if (message.length > MAX_STAGE_TEXT_LENGTH) {
      return `Ошибка: поле message не должно превышать ${MAX_STAGE_TEXT_LENGTH} символов.`
    }
    if (args.action === 'start' && args.previous_result !== undefined) {
      if (typeof args.previous_result !== 'string') {
        return 'Ошибка: поле previous_result должно быть строкой.'
      }
      if (normalizeStageText(args.previous_result).length > MAX_STAGE_TEXT_LENGTH) {
        return `Ошибка: поле previous_result не должно превышать ${MAX_STAGE_TEXT_LENGTH} символов.`
      }
    }
    return null
  }

  async execute(argumentsJson: string, _blackboard: Blackboard): Promise<ToolResult> {
    const validationError = this.validate(argumentsJson)
    const args = parseStageArgs(argumentsJson)
    if (!args || validationError) {
      return { formattedContent: validationError || 'Ошибка параметров stage_message.', error: true }
    }

    const action = args.action as StageMessageAction
    const message = normalizeStageText(args.message)
    const previousResult = action === 'start' ? normalizeStageText(args.previous_result) : ''
    const stageControl: StageControlPayload = {
      action,
      message,
      ...(previousResult ? { previousResult } : {})
    }

    return {
      formattedContent: 'ok',
      success: true,
      data: { stageControl }
    }
  }
}
