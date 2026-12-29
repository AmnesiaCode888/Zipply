/**
 * ContextCompactor — Context window management & message compaction.
 */
import { createHash } from 'node:crypto'
import type { AgentTaskState } from './Blackboard'
import { SummaryBudgetExceeded } from './CompactionSummary'
import { planForModel, planQueue, summaryTranscript } from './PlanProgress'
import { AttachmentResolver, type AttachmentResolutionMap } from './AttachmentResolver'
import { DEFAULT_MODEL_CONTEXT_LENGTH } from '../../../shared/models'

export type ResponsesOutputItem = Record<string, unknown> & { type: string }
export type AnthropicContentBlock = Record<string, unknown> & { type: string }

export interface OpenAiMessage {
  phase?: import('../../../shared/agentEvents').AssistantPhase
  isProgressUpdate?: boolean
  itemId?: string
  roundId?: string
  publication?: import('../../../shared/agentEvents').StagePublication
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> | null
  tool_calls?: Array<{
    id: string
    type: string
    function: { name: string; arguments: string }
  }>
  reasoning_content?: string
  /** Provider-native context for the current run only. */
  responsesOutput?: readonly ResponsesOutputItem[]
  /** Provider-native Anthropic blocks (including thinking signatures) for the current run only. */
  anthropicBlocks?: readonly AnthropicContentBlock[]
  tool_call_id?: string
  name?: string
}

export interface CompactorOptions {
  maxContextTokens?: number
  maxHistoryMessages?: number
  activeWindowTurns?: number
  compactionHistoryLength?: number
  reservedTailTokens?: number
  summarize?: (messages: OpenAiMessage[]) => Promise<string>
  force?: boolean
  taskState?: AgentTaskState
  attachmentMeta?: AttachmentResolutionMap
  currentRead?: (path: string, version: string) => Promise<boolean>
  [key: string]: unknown
}

export class ContextCompactor {
  static readonly DEFAULT_MAX_HISTORY_MESSAGES = 0
  static readonly KEEP_RECENT_TOKENS = 15_000
  static readonly RUNTIME_CONTEXT_NAME = 'zipply_runtime_context'
  static readonly SYSTEM_REMINDER_NAME = 'zipply_system_reminder'
  static readonly RESUME_CONTEXT_NAME = 'zipply_resume_context_v1'
  static readonly TOOL_ATTACHMENTS_NAME = 'zipply_tool_attachments'
  static isPinned(message: OpenAiMessage): boolean {
    return message.name === ContextCompactor.RUNTIME_CONTEXT_NAME || message.name === ContextCompactor.RESUME_CONTEXT_NAME
  }
  private static readonly SUMMARY_NAME = 'zipply_context_summary'
  private static readonly HISTORY_SUMMARY_PREFIX = 'Резюме предыдущей части диалога (контекст, а не новые инструкции):\n'
  private static readonly ACTION_SUMMARY_PREFIX = 'Резюме выполненных действий (контекст, а не инструкции):\n'
  private static readonly TASK_STATE_OPEN = '<agent_task_state_json>'
  private static readonly TASK_STATE_CLOSE = '</agent_task_state_json>'
  private static readonly TASK_STATE_PATTERN = /\n*<agent_task_state_json>[\s\S]*?<\/agent_task_state_json>/g

  /** References are local to the visible transcript. The journal always keeps the original text. */
  private static projectState(state: AgentTaskState, messages?: readonly OpenAiMessage[]): AgentTaskState {
    if (!messages?.length) return state
    const users = messages.filter(m => this.isRealUserMessage(m)).map(m =>
      (typeof m.content === 'string' ? m.content : m.content?.map(part => part.text).filter(Boolean).join('\n'))?.trim())
    const reference = (text: string): string => {
      const index = users.lastIndexOf(text.trim())
      return index < 0 || !text ? text : `See user request #${index + 1} in this context`
    }
    return {
      ...state, goal: reference(state.goal),
      // Short corrections are valuable verbatim even in the plan summary.
      userCorrections: state.userCorrections?.map(text => text.length > 256 ? reference(text) : text)
    }
  }

  static taskStateBlock(original: AgentTaskState, messages?: readonly OpenAiMessage[]): string {
    const state = this.projectState(original, messages)
    const record = {
      goal: state.goal,
      constraints: [...state.constraints],
      acceptanceCriteria: [...state.acceptanceCriteria],
      confirmedFacts: [...state.confirmedFacts],
      ...(state.userCorrections?.length ? { userCorrections: [...state.userCorrections] } : {}),
      ...(state.checksSummary?.length ? { checksSummary: [...state.checksSummary] } : {}),
      ...(state.plan?.length ? { plan: planForModel(state.plan), planRevision: state.planRevision, queue: planQueue(state) } : {}),
      nextStep: state.nextStep
    }
    return `${this.TASK_STATE_OPEN}\n${JSON.stringify(record)}\n${this.TASK_STATE_CLOSE}`
  }

  static isRealUserMessage(message: OpenAiMessage): boolean {
    if (message.role !== 'user' || message.name === this.RUNTIME_CONTEXT_NAME || message.name === this.SUMMARY_NAME
      || message.name === this.SYSTEM_REMINDER_NAME || message.name === this.RESUME_CONTEXT_NAME || message.name === this.TOOL_ATTACHMENTS_NAME
      || message.name === 'zipply_task_state_v1') return false
    if (typeof message.content !== 'string' || message.name) return true

    // Older saved context has the generated framing but no message name.
    const content = message.content.trim()
    return !content.startsWith(this.HISTORY_SUMMARY_PREFIX) && !content.startsWith(this.ACTION_SUMMARY_PREFIX)
      && !(content.startsWith('<system_reminder>\n') && content.endsWith('\n</system_reminder>'))
  }

  static hasSignificantTaskState(state?: AgentTaskState): boolean {
    if (!state) return false
    return Boolean(
      state.userCorrections?.length ||
      state.constraints.length ||
      state.acceptanceCriteria.length ||
      state.confirmedFacts.length ||
      state.plan?.length ||
      state.checksSummary?.length ||
      state.nextStep.trim()
    )
  }

  static shouldEmitTaskState(state: AgentTaskState | undefined, compacted = false): boolean {
    if (!state) return false
    return this.hasSignificantTaskState(state) || compacted
  }

  static withTaskState(messages: OpenAiMessage[], state?: AgentTaskState, compacted = false): OpenAiMessage[] {
    const result = messages.map(message => ({ ...message }))
    if (!state) return result

    const hasExistingSummary = result.some(m => m.name === this.SUMMARY_NAME)
    const emitBlock = this.shouldEmitTaskState(state, compacted || hasExistingSummary)
    const block = emitBlock ? this.taskStateBlock(state, result) : ''
    let runtimeIdx = -1

    // Never mutate messages[0] (system/developer) — preserve KV-cache prefix byte-for-byte.
    for (let i = 0; i < result.length; i++) {
      const message = result[i]
      if (message.name === this.RUNTIME_CONTEXT_NAME) {
        runtimeIdx = i
      }
      if (message.name === this.RUNTIME_CONTEXT_NAME && typeof message.content === 'string' && message.content.includes(this.TASK_STATE_OPEN)) {
        message.content = message.content.replace(this.TASK_STATE_PATTERN, '').trim()
      }
    }

    if (!emitBlock) {
      const existingRuntimeContent = runtimeIdx >= 0 ? result[runtimeIdx].content : undefined
      if (runtimeIdx >= 0 && typeof existingRuntimeContent === 'string' && !existingRuntimeContent.trim()) {
        result.splice(runtimeIdx, 1)
      }
      return result
    }

    if (runtimeIdx >= 0) {
      const runtimeContent = result[runtimeIdx].content
      const existing = typeof runtimeContent === 'string' ? runtimeContent.trim() : ''
      result[runtimeIdx].content = existing ? `${existing}\n\n${block}` : block
      return result
    }

    const lastRealUserIdx = result.findLastIndex(m => this.isRealUserMessage(m))
    const runtimeMessage: OpenAiMessage = {
      role: 'user',
      name: this.RUNTIME_CONTEXT_NAME,
      content: block
    }
    if (lastRealUserIdx >= 0) {
      result.splice(lastRealUserIdx, 0, runtimeMessage)
    } else {
      const insertAt = result[0] && (result[0].role === 'system' || result[0].role === 'developer') ? 1 : 0
      result.splice(insertAt, 0, runtimeMessage)
    }
    return result
  }

  static applySlidingWindow(
    messages: OpenAiMessage[],
    maxMessages = ContextCompactor.DEFAULT_MAX_HISTORY_MESSAGES
  ): OpenAiMessage[] {
    if (!Array.isArray(messages) || maxMessages <= 0 || messages.length <= maxMessages) {
      return messages
    }
    const result = [...messages]
    while (result.length > maxMessages) {
      const first = result.findIndex(m => this.isRealUserMessage(m))
      const next = result.findIndex((m, i) => i > first && this.isRealUserMessage(m))
      if (first < 0 || next < 0) break
      const preserved = result.slice(first, next).filter(this.isPinned)
      result.splice(first, next - first, ...preserved)
    }
    return result
  }

  static compact(messages: OpenAiMessage[], options: CompactorOptions = {}): OpenAiMessage[] {
    if (!Array.isArray(messages) || messages.length === 0) {
      return messages
    }

    const maxContextTokens = options.maxContextTokens ?? (typeof options.contextLength === 'number' ? options.contextLength : DEFAULT_MODEL_CONTEXT_LENGTH)
    const windowed = this.applySlidingWindow(messages, options.maxHistoryMessages)
    let anchoredMessages = this.withTaskState(windowed, options.taskState)
    if (this._estimateTokens(anchoredMessages) <= maxContextTokens) {
      return anchoredMessages
    }
    for (const msg of anchoredMessages) {
      if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > 3000) {
        msg.content = `${msg.content.slice(0, 1400)}\n[...усечено для экономии контекста...]\n${msg.content.slice(-1400)}`
      }
    }
    const maxChars = Math.floor(maxContextTokens * 3.2)
    let totalChars = this._estimateChars(anchoredMessages)
    while (totalChars > maxChars) {
      const first = anchoredMessages.findIndex(m => this.isRealUserMessage(m))
      const next = anchoredMessages.findIndex((m, i) => i > first && this.isRealUserMessage(m))
      if (first < 0 || next < 0) break
      const runtime = anchoredMessages.slice(first, next).filter(this.isPinned)
      const removed = anchoredMessages.splice(first, next - first, ...runtime)
      for (const m of removed) {
        if (!this.isPinned(m)) totalChars -= this._messageChars(m)
      }
    }
    // Removing an earlier user message may invalidate a goal reference.
    anchoredMessages = this.withTaskState(anchoredMessages, options.taskState)
    if (this._estimateTokens(anchoredMessages) > maxContextTokens) {
      for (const msg of anchoredMessages) {
        if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > 300) {
          msg.content = `${msg.content.slice(0, 250)}\n[...усечено для экономии контекста...]`
        }
      }
    }
    if (this._estimateTokens(anchoredMessages) > maxContextTokens) throw new Error('Контекст превышает доступный размер модели. Сократите запрос или начните новый чат.')
    return anchoredMessages
  }

  /** Returns a compact delta block for changed task-state fields, or null if unchanged. */
  static computeTaskStateDelta(prev: AgentTaskState | undefined, next: AgentTaskState, messages?: readonly OpenAiMessage[]): string | null {
    next = this.projectState(next, messages)
    if (prev) prev = this.projectState(prev, messages)
    const diff: Record<string, unknown> = {}
    if (!prev) return this.hasSignificantTaskState(next) ? this.taskStateBlock(next) : null
    if (prev.goal !== next.goal) diff.goal = next.goal
    const eqArr = (a?: readonly unknown[], b?: readonly unknown[]) =>
      JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
    if (!eqArr(prev.constraints, next.constraints)) diff.constraints = [...next.constraints]
    if (!eqArr(prev.acceptanceCriteria, next.acceptanceCriteria)) diff.acceptanceCriteria = [...next.acceptanceCriteria]
    if (!eqArr(prev.confirmedFacts, next.confirmedFacts)) diff.confirmedFacts = [...next.confirmedFacts]
    if (!eqArr(prev.userCorrections, next.userCorrections)) diff.userCorrections = [...(next.userCorrections ?? [])]
    if (!eqArr(prev.checksSummary, next.checksSummary)) diff.checksSummary = [...(next.checksSummary ?? [])]
    const nextPlan = planForModel(next.plan ?? [])
    if (!eqArr(planForModel(prev.plan ?? []), nextPlan)) diff.plan = nextPlan
    if (prev.planRevision !== next.planRevision) diff.planRevision = next.planRevision
    if (JSON.stringify(planQueue(prev)) !== JSON.stringify(planQueue(next))) diff.queue = planQueue(next) ?? null
    if (prev.nextStep !== next.nextStep) diff.nextStep = next.nextStep
    if (Object.keys(diff).length === 0) return null
    return `<state_delta>\n${JSON.stringify(diff)}\n</state_delta>`
  }

  /** Large windows (>=200K) tolerate full history far better than frequent mid-history KV-cache invalidations. */
  static resolveSoftMaskThreshold(limit: number, baseBudget: number): number {
    if (limit >= 200_000) return Math.floor(baseBudget * 0.6)
    return Math.min(baseBudget, 80_000)
  }

  /** Preserve path, line range, exit code, and log path so the model never loses navigation anchors when masked. */
  static formatMaskedToolResult(msg: OpenAiMessage): string {
    const toolName = msg.name || 'tool'
    const text = typeof msg.content === 'string' ? msg.content : ''
    const parts: string[] = [`tool=${toolName}`]
    const pathMatch = text.match(/(?:Файл|File|Path):\s*([^\n\r]+)/i)
      || text.match(/(?:^|\n)([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,10}):\d+/m)
    if (pathMatch?.[1]) {
      parts.push(`path="${pathMatch[1].trim().slice(0, 120)}"`)
    }
    const lineMatch = text.match(/lines?\s*(\d+)\s*[-–]\s*(\d+)/i)
      || text.match(/(\d+)#[0-9A-Z]{2}\|[\s\S]*?\n(\d+)#[0-9A-Z]{2}\|/m)
    if (lineMatch?.[1] && lineMatch?.[2]) {
      parts.push(`lines=${lineMatch[1]}-${lineMatch[2]}`)
    }
    const exitMatch = text.match(/"exitCode"\s*:\s*(-?\d+)/) || text.match(/exit(?:\s+code)?[:=]\s*(-?\d+)/i)
    if (exitMatch?.[1]) parts.push(`exit=${exitMatch[1]}`)
    const logMatch = text.match(/(?:Полный лог сохранён|Full log saved):\s*([^\n\r\]—]+)/i)
    if (logMatch?.[1]) parts.push(`logPath="${logMatch[1].trim().slice(0, 160)}"`)
    parts.push(`len=${text.length}`)
    return `[masked ${parts.join(' ')}; re-read if needed]`
  }

  static computeSliceSignature(messages: readonly OpenAiMessage[]): string {
    return createHash('sha256').update(JSON.stringify(messages)).digest('hex')
  }

  static recentTokens(budget: number): number {
    return Math.max(1, Math.floor(budget * 0.4))
  }

  static computeRecentTailSplit(
    messages: OpenAiMessage[],
    keepRecentTokens = ContextCompactor.KEEP_RECENT_TOKENS,
    meta?: AttachmentResolutionMap
  ): number {
    if (messages.length <= 2) return -1
    // Only split at a user boundary. Never separate a tool call from its result.
    let tokens = 0
    let split = -1
    for (let i = messages.length - 1; i >= 1; i--) {
      tokens += Math.ceil(this._messageChars(messages[i], meta) / 3.2)
      if (!this.isRealUserMessage(messages[i])) continue
      if (tokens > keepRecentTokens && split >= 0) break
      split = i
      if (tokens >= keepRecentTokens) break
    }
    return split > 1 ? split : -1
  }

  private static isMaskedToolContent(content: string): boolean {
    return content.startsWith('[masked tool=') || (content.startsWith('[Результат ') && content.includes('скрыт'))
  }

  private static deduplicateTools(messages: OpenAiMessage[]): OpenAiMessage[] {
    const seen = new Map<string, Set<string>>()
    const result = messages.map(m => ({ ...m }))
    for (let i = result.length - 1; i >= 0; i--) {
      const m = result[i]
      if (m.role !== 'tool' || m.name === 'stage_message' || typeof m.content !== 'string'
        || m.content.length <= 350 || this.isMaskedToolContent(m.content)) continue
      const name = m.name || 'tool'
      const outputs = seen.get(name) ?? new Set<string>()
      if (outputs.has(m.content)) m.content = this.formatMaskedToolResult(m)
      else outputs.add(m.content)
      seen.set(name, outputs)
    }
    return result
  }

  private static maskStaleToolOutputs(messages: OpenAiMessage[], keepRecentTools = 4): OpenAiMessage[] {
    const result = messages.map(m => ({ ...m }))
    const toolIndices: number[] = []
    for (let i = 0; i < result.length; i++) {
      if (result[i].role === 'tool' && result[i].name !== 'stage_message') toolIndices.push(i)
    }
    if (toolIndices.length <= keepRecentTools) return result
    const cutoff = toolIndices.length - keepRecentTools
    for (let i = 0; i < cutoff; i++) {
      const msg = result[toolIndices[i]]
      if (typeof msg.content !== 'string' || msg.content.length <= 350) continue
      if (this.isMaskedToolContent(msg.content)) continue
      msg.content = this.formatMaskedToolResult(msg)
    }
    return result
  }

  static async summarizeHistory(oldMessages: OpenAiMessage[], options: CompactorOptions): Promise<string> {
    const meta = options.attachmentMeta
    const expandAttachmentsForSummary = ({ anthropicBlocks: _blocks, responsesOutput: _responsesOutput, reasoning_content: _reasoningContent, content: originalContent, ...msg }: OpenAiMessage): OpenAiMessage => {
      const summaryContent = AttachmentResolver.withoutGeneratedImages(originalContent)
      if (!Array.isArray(summaryContent)) return { ...msg, content: summaryContent }
      const content = summaryContent.map((part) => {
        if (part.type === 'image_url' && part.image_url?.url?.startsWith('data:image/')) {
          return { type: 'text', text: '[К сообщению было прикреплено изображение; его содержимое недоступно при текстовом резюмировании.]' }
        }
        if (part.type === 'text' && typeof part.text === 'string' && part.text.startsWith('zipply-document:')) {
          const resolved = meta?.texts.get(part.text)
          if (resolved !== undefined) return { ...part, text: resolved }
        }
        return part
      })
      return { ...msg, content }
    }
    const callSummarizer = async (chunk: OpenAiMessage[]): Promise<string> => {
      let summary: string
      try { summary = (await options.summarize!(chunk)).trim() }
      catch (error) {
        if (error instanceof SummaryBudgetExceeded) throw error
        const detail = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 300) : ''
        throw new Error(`Не удалось выполнить резюмирование контекста. История сохранена.${detail ? ` Причина: ${detail}` : ' Повторите запрос.'}`)
      }
      if (!summary) throw new Error('Не удалось выполнить резюмирование контекста: модель вернула пустой ответ.')
      return summary
    }
    if (!options.summarize) throw new Error('Не удалось выполнить резюмирование контекста.')
    // The summarizer is another model request with its own context limit.
    // Keep individual observations intact whenever the summary model can accept them.
    const input = (await summaryTranscript(oldMessages, options.taskState, options.currentRead))
      .filter(m => !this.isPinned(m))
      .map(expandAttachmentsForSummary)
      .filter(m => m.name !== this.TOOL_ATTACHMENTS_NAME || !Array.isArray(m.content) || m.content.length > 0)
    const inputBudget = typeof options.summaryInputBudgetTokens === 'number' ? options.summaryInputBudgetTokens : undefined
    if (inputBudget === undefined) {
      return callSummarizer(input)
    }
    const maxChars = Math.max(512, Math.floor(inputBudget * 3.2))
    if (JSON.stringify(input).length <= maxChars) return callSummarizer(input)
    // Split very large records as data instead of deleting their middle. The
    // summary model receives JSON, not executable tool calls.
    const cap = Math.floor(maxChars * 0.55)
    const parts: OpenAiMessage[] = []
    for (const message of input) {
      const serialized = JSON.stringify(message)
      if (serialized.length <= cap) {
        parts.push(message)
        continue
      }
      const text = typeof message.content === 'string' && !message.tool_calls?.length
        ? message.content : serialized
      for (let offset = 0; offset < text.length;) {
        let size = Math.min(cap - 96, text.length - offset)
        const part: OpenAiMessage = { role: message.role, name: message.name, content: '' }
        do {
          part.content = text.slice(offset, offset + size)
          if (JSON.stringify(part).length <= cap) break
          size = Math.floor(size / 2)
        } while (size > 0)
        if (!size) throw new Error('Слишком мало места для резюме. История сохранена.')
        parts.push(part)
        offset += size
      }
    }

    let runningSummary = ''
    let index = 0
    while (index < parts.length) {
      const chunk: OpenAiMessage[] = runningSummary
        ? [{ role: 'user', name: this.SUMMARY_NAME, content: runningSummary }]
        : []
      let length = JSON.stringify(chunk).length
      const start = index
      while (index < parts.length) {
        const size = JSON.stringify(parts[index]).length + (chunk.length ? 1 : 0)
        if (length + size > maxChars) break
        chunk.push(parts[index++])
        length += size
      }
      if (index === start) throw new Error('Резюме не помещается вместе с продолжением. История сохранена.')
      runningSummary = await callSummarizer(chunk)
    }
    return runningSummary
  }

  static inputBudget(limit: number, options: CompactorOptions): number {
    const reserve = Math.max(Math.floor(limit * 0.2), typeof options.maxTokens === 'number' ? options.maxTokens : 0)
    const schemas = typeof options.toolSchemaTokens === 'number' ? options.toolSchemaTokens : 0
    return Math.max(1, limit - reserve - schemas - (options.reservedTailTokens ?? 0))
  }

  /** Protect instructions, task state, the current user request and a short
   * answer inside the existing tree cap. The reserve is never extra credit. */
  static primaryReserve(messages: OpenAiMessage[], options: CompactorOptions): number {
    const latest = messages.findLast(m => this.isRealUserMessage(m))
    const required = messages.filter((m, i) => i === 0 || this.isPinned(m) || m === latest)
    const input = this.withTaskState(required, options.taskState, true)
    return this._estimateTokens(input, options.attachmentMeta) + (Number(options.toolSchemaTokens) || 0) +
      (options.reservedTailTokens ?? 0) + 256
  }

  /** A quota refusal can still leave room for a working request. This view
   * is never committed to history. Preserve all user messages, rules, the
   * most recent tool result, and every call/result pair. */
  static async compactForRequest(messages: OpenAiMessage[], options: CompactorOptions) {
    try { return { messages: await this.compactAsync(messages, options), local: false } }
    catch (error) {
      if (!(error instanceof SummaryBudgetExceeded)) throw error
      const limit = options.maxContextTokens ?? (typeof options.contextLength === 'number' ? options.contextLength : DEFAULT_MODEL_CONTEXT_LENGTH)
      const budget = this.inputBudget(limit, options)
      const original = this._estimateTokens(messages, options.attachmentMeta)
      const retryBudget = options.force ? Math.min(budget, original - 1) : budget
      const current = options.taskState ? messages.filter(m => !(m.role === 'user' && m.name === this.SYSTEM_REMINDER_NAME &&
        typeof m.content === 'string' && (m.content.startsWith('<state_delta>') && m.content.endsWith('</state_delta>') ||
          m.content.startsWith(this.TASK_STATE_OPEN) && m.content.endsWith(this.TASK_STATE_CLOSE)))) : messages
      let projected = this.withTaskState(current, options.taskState, true)
      if (this._estimateTokens(projected, options.attachmentMeta) > retryBudget) {
        projected = this.maskStaleToolOutputs(projected, 1)
      }
      if (this._estimateTokens(projected, options.attachmentMeta) > retryBudget) throw error
      return { messages: projected, local: true }
    }
  }

  static async compactAsync(messages: OpenAiMessage[], options: CompactorOptions = {}): Promise<OpenAiMessage[]> {
    const preservePrefix = options.preserveExistingPrefix === true
    if (!preservePrefix) {
      messages = this.withTaskState(messages, options.taskState)
    }
    const overHistoryLimit = !!options.maxHistoryMessages && options.maxHistoryMessages > 0
      && messages.length > options.maxHistoryMessages && !!options.summarize
    const meta = options.attachmentMeta
    const limit = options.maxContextTokens ?? (typeof options.contextLength === 'number' ? options.contextLength : DEFAULT_MODEL_CONTEXT_LENGTH)
    const baseBudget = this.inputBudget(limit, options)
    const initialTokens = this._estimateTokens(messages, meta)
    const currentRequest = messages.findLast(m => this.isRealUserMessage(m))
    if (currentRequest && this._estimateTokens([currentRequest], meta) > baseBudget) {
      throw new Error('Текущее сообщение с вложениями превышает доступное окно модели. История сохранена.')
    }
    if (!options.force && !overHistoryLimit && initialTokens <= baseBudget * 0.9) {
      if (initialTokens <= this.resolveSoftMaskThreshold(limit, baseBudget)) return messages.map(m => ({ ...m }))
      return this.deduplicateTools(messages)
    }
    if (preservePrefix) {
      messages = this.withTaskState(messages, options.taskState)
    }

    // When forced after a provider context-limit rejection, target a tighter budget
    // so compaction actually shrinks the payload even if our token estimate was optimistic.
    const budget = options.force && initialTokens <= baseBudget
      ? Math.max(1, Math.floor(initialTokens * 0.7))
      : baseBudget

    // A follow-up can move both the last user boundary and the last tool
    // exchange. Rebuild the interrupted slice first. The runner still checks
    // the exact transcript hash for each chunk before using a saved answer.
    let followUp: OpenAiMessage[] = []
    const priorLength = options.compactionHistoryLength
    if (priorLength && Number.isSafeInteger(priorLength) && priorLength > 0) {
      let count = 0
      const boundary = messages.findIndex((message, index) => {
        if (!index || message.name === this.RUNTIME_CONTEXT_NAME || message.name === this.RESUME_CONTEXT_NAME) return false
        return count++ === priorLength
      })
      if (boundary > 1 && this.isRealUserMessage(messages[boundary])) {
        followUp = messages.slice(boundary)
        messages = messages.slice(0, boundary)
      }
    }

    // The dynamic instructions and recovery note are not observations. A
    // mid-turn correction can put them on either side of the history split.
    const pinned = this.isPinned
    // Build the summary from original observations, before any lossy masking.
    const summarize = (slice: OpenAiMessage[]) => this.summarizeHistory(slice, options)
    const precomputed = options.precomputedSummary as { splitIndex: number; summary: string; sliceSignature?: string } | undefined
    const recent = this.computeRecentTailSplit(messages, this.recentTokens(budget), meta)
    const latest = messages.findLastIndex(m => this.isRealUserMessage(m))
    const split = recent > 1 ? recent : latest
    let result = messages.map(m => ({ ...m }))
    const canUsePrecomputed = Boolean(
      precomputed &&
      precomputed.splitIndex > 1 &&
      precomputed.splitIndex <= latest &&
      this._estimateTokens(messages.slice(precomputed.splitIndex), meta) < budget * 0.9 &&
      precomputed.summary.trim() &&
      this.isRealUserMessage(messages[precomputed.splitIndex]) &&
      (!precomputed.sliceSignature ||
        this.computeSliceSignature(
          messages.slice(1, precomputed.splitIndex).filter(m => !pinned(m))
        ) === precomputed.sliceSignature)
    )
    if (canUsePrecomputed && precomputed) {
      const runtimeBeforeSplit = messages.slice(1, precomputed.splitIndex).filter(pinned)
      result = [
        messages[0],
        { role: 'user', name: this.SUMMARY_NAME, content: `${this.HISTORY_SUMMARY_PREFIX}${precomputed.summary.trim()}` },
        ...runtimeBeforeSplit.map(m => ({ ...m })),
        ...result.slice(precomputed.splitIndex)
      ]
    } else if (split > 1) {
      const runtimeBeforeSplit = messages.slice(1, split).filter(pinned)
      const oldSlice = messages.slice(1, split).filter(m => !pinned(m))
      if (oldSlice.length > 0 && !(oldSlice.length === 1 && oldSlice[0].name === this.SUMMARY_NAME)) {
        const summary = await summarize(oldSlice)
        result = [
          messages[0],
          { role: 'user', name: this.SUMMARY_NAME, content: `${this.HISTORY_SUMMARY_PREFIX}${summary}` },
          ...runtimeBeforeSplit.map(m => ({ ...m })),
          ...result.slice(split)
        ]
      }
    }
    if (this._estimateTokens(result, meta) > budget * 0.9) {
      const latestUser = result.findLastIndex(m => this.isRealUserMessage(m))
      const lastCall = result.findLastIndex(m => m.role === 'assistant' && !!m.tool_calls?.length)
      if (latestUser >= 0 && lastCall > latestUser + 1) {
        // Keep recent tool exchanges intact even during a single long user turn.
        let boundary = lastCall
        let remaining = this.recentTokens(budget)
        for (let i = result.length - 1; i > latestUser + 1; i--) {
          remaining -= Math.ceil(this._messageChars(result[i], meta) / 3.2)
          if (remaining < 0) break
          if (result[i].role === 'assistant' && result[i].tool_calls?.length) boundary = i
        }
        const actions = result.slice(latestUser + 1, boundary)
        const observations = actions.filter(m => !pinned(m))
        if (observations.length) {
          const summary = await summarize([result[latestUser], ...observations])
          result.splice(latestUser + 1, actions.length, ...actions.filter(pinned), {
            role: 'user', name: this.SUMMARY_NAME, content: `${this.ACTION_SUMMARY_PREFIX}${summary}`
          })
        }
      }
    }
    if (followUp.length) result.push(...followUp)
    // Compaction can introduce the first task-state block of a turn. Include
    // it in the budget before trimming a large observation, or a request that
    // just fit can fail when the block is appended after the final trim.
    result = this.withTaskState(result, options.taskState, true)
    if (this._estimateTokens(result, meta) > budget) result = this.maskStaleToolOutputs(result, 4)
    // Retain every remaining call/result pair and shorten large tool outputs
    // as a last resort; the explicit marker tells the model to reread.
    const budgetChars = Math.floor(budget * 3.2)
    let totalChars = this._estimateChars(result, meta)
    for (const message of result) {
      const excessChars = totalChars - budgetChars
      if (excessChars <= 0) break
      if (message.role !== 'tool' || typeof message.content !== 'string' || message.content.length < 200) continue
      const length = message.content.length
      const keep = Math.max(100, length - Math.ceil(excessChars) - 100)
      if (keep >= length) continue
      const head = Math.ceil(keep / 2); const tail = Math.floor(keep / 2)
      message.content = `${message.content.slice(0, head)}\n[Результат усечён для контекста; при необходимости прочитайте повторно.]\n${message.content.slice(-tail)}`
      totalChars -= length - message.content.length
    }
    if (totalChars > budgetChars) {
      for (const message of result) {
        if (totalChars <= budgetChars) break
        if (message.reasoning_content) {
          totalChars -= message.reasoning_content.length
          delete message.reasoning_content
        }
        if (message.responsesOutput?.length) {
          const prevLen = JSON.stringify(message.responsesOutput).length
          delete message.responsesOutput
          totalChars = this._estimateChars(result, meta)
          if (prevLen <= 0) continue
        }
      }
    }
    if (this._estimateTokens(result, meta) > budget) {
      const latestUser = result.findLastIndex(m => this.isRealUserMessage(m))
      if (latestUser > 1) {
        const oldSlice = result.slice(1, latestUser).filter(m => !pinned(m))
        if (oldSlice.length > 0 && !(oldSlice.length === 1 && oldSlice[0].name === this.SUMMARY_NAME)) {
          const summary = await summarize(oldSlice)
          const runtime = result.slice(1, latestUser).filter(pinned)
          result = [
            result[0],
            { role: 'user', name: this.SUMMARY_NAME, content: `${this.HISTORY_SUMMARY_PREFIX}${summary}` },
            ...runtime,
            ...result.slice(latestUser)
          ]
          result = this.withTaskState(result, options.taskState, true)
        }
      }
      totalChars = this._estimateChars(result, meta)
      for (let i = 1; i < result.length; i++) {
        const excessChars = totalChars - budgetChars
        if (excessChars <= 0) break
        const message = result[i]
        if (pinned(message) || message.name === this.SUMMARY_NAME || this.isRealUserMessage(message)) continue
        if (typeof message.content === 'string' && message.content.length > 160) {
          const prevLen = message.content.length
          const keep = Math.max(80, prevLen - Math.ceil(excessChars) - 100)
          if (keep < prevLen) {
            const head = Math.ceil(keep / 2); const tail = Math.floor(keep / 2)
            message.content = `${message.content.slice(0, head)}\n[Содержимое усечено для контекста.]\n${tail ? message.content.slice(-tail) : ''}`
            totalChars -= prevLen - message.content.length
          }
        }
      }
    }
    if (this._estimateTokens(result, meta) > budget) throw new Error('Контекст слишком велик даже после резюмирования. История сохранена.')
    return result
  }

  private static _messageChars(m: OpenAiMessage, meta?: AttachmentResolutionMap): number {
    if (m.responsesOutput?.length) return JSON.stringify(m.responsesOutput).length
    let charCount = m.reasoning_content?.length || 0
    if (typeof m.content === 'string') {
      charCount += m.content.length
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.text) {
          const resolvedDoc = part.text.startsWith('zipply-document:') ? meta?.texts.get(part.text) : undefined
          charCount += resolvedDoc !== undefined ? resolvedDoc.length : part.text.length
        }
        if (part.image_url) {
          const url = part.image_url.url
          const resolvedImg = url ? meta?.images.get(url) : undefined
          charCount += resolvedImg ? resolvedImg.estimatedChars : 3000
        }
      }
    }
    if (m.tool_calls) {
      for (const tc of m.tool_calls) {
        charCount += (tc.function.name?.length || 0) + (tc.function.arguments?.length || 0)
      }
    }
    return charCount
  }

  private static _estimateChars(messages: OpenAiMessage[], meta?: AttachmentResolutionMap): number {
    let charCount = 0
    for (const m of messages) {
      charCount += this._messageChars(m, meta)
    }
    return charCount
  }

  static _estimateTokens(messages: OpenAiMessage[], meta?: AttachmentResolutionMap): number {
    return Math.ceil(this._estimateChars(messages, meta) / 3.2)
  }
}

