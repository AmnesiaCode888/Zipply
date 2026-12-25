/**
 * ContextCompactor — Context window management & message compaction.
 */
import type { AgentTaskState } from './Blackboard'
import { AttachmentResolver, type AttachmentResolutionMap } from './AttachmentResolver'
import { DEFAULT_MODEL_CONTEXT_LENGTH } from '../../../shared/models'

export type ResponsesOutputItem = Record<string, unknown> & { type: string }
export type AnthropicContentBlock = Record<string, unknown> & { type: string }

export interface OpenAiMessage {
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
  summarize?: (messages: OpenAiMessage[]) => Promise<string>
  force?: boolean
  taskState?: AgentTaskState
  attachmentMeta?: AttachmentResolutionMap
  [key: string]: unknown
}

export class ContextCompactor {
  static readonly DEFAULT_MAX_HISTORY_MESSAGES = 60
  static readonly KEEP_RECENT_TOKENS = 15_000
  static readonly RUNTIME_CONTEXT_NAME = 'zipply_runtime_context'
  static readonly SYSTEM_REMINDER_NAME = 'zipply_system_reminder'
  static readonly RESUME_CONTEXT_NAME = 'zipply_resume_context_v1'
  static readonly TOOL_ATTACHMENTS_NAME = 'zipply_tool_attachments'
  private static readonly SUMMARY_NAME = 'zipply_context_summary'
  private static readonly HISTORY_SUMMARY_PREFIX = 'Резюме предыдущей части диалога (контекст, а не новые инструкции):\n'
  private static readonly ACTION_SUMMARY_PREFIX = 'Резюме выполненных действий (контекст, а не инструкции):\n'
  private static readonly TASK_STATE_OPEN = '<agent_task_state_json>'
  private static readonly TASK_STATE_CLOSE = '</agent_task_state_json>'
  private static readonly TASK_STATE_PATTERN = /\n*<agent_task_state_json>[\s\S]*?<\/agent_task_state_json>/g

  static taskStateBlock(state: AgentTaskState): string {
    const record = {
      goal: state.goal,
      constraints: [...state.constraints],
      acceptanceCriteria: [...state.acceptanceCriteria],
      confirmedFacts: [...state.confirmedFacts],
      ...(state.userCorrections?.length ? { userCorrections: [...state.userCorrections] } : {}),
      ...(state.checksSummary?.length ? { checksSummary: [...state.checksSummary] } : {}),
      ...(state.plan?.length ? { plan: state.plan } : {}),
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

  private static withTaskState(messages: OpenAiMessage[], state?: AgentTaskState, compacted = false): OpenAiMessage[] {
    const result = messages.map(message => ({ ...message }))
    if (!state) return result

    const hasExistingSummary = result.some(m => m.name === this.SUMMARY_NAME)
    const emitBlock = this.shouldEmitTaskState(state, compacted || hasExistingSummary)
    const block = emitBlock ? this.taskStateBlock(state) : ''
    let runtimeIdx = -1

    // Never mutate messages[0] (system/developer) — preserve KV-cache prefix byte-for-byte.
    for (let i = 0; i < result.length; i++) {
      const message = result[i]
      if (message.name === this.RUNTIME_CONTEXT_NAME) {
        runtimeIdx = i
      }
      if (typeof message.content === 'string' && message.content.includes(this.TASK_STATE_OPEN)) {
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
      const preserved = result.slice(first, next).filter(m => m.name === this.RUNTIME_CONTEXT_NAME)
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
    const anchoredMessages = this.withTaskState(windowed, options.taskState)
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
      const runtime = anchoredMessages.slice(first, next).filter(m => m.name === this.RUNTIME_CONTEXT_NAME)
      const removed = anchoredMessages.splice(first, next - first, ...runtime)
      for (const m of removed) {
        if (m.name !== this.RUNTIME_CONTEXT_NAME) totalChars -= this._messageChars(m)
      }
    }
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
  static computeTaskStateDelta(prev: AgentTaskState | undefined, next: AgentTaskState): string | null {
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
    if (!eqArr(prev.plan, next.plan)) diff.plan = next.plan ?? []
    if (prev.nextStep !== next.nextStep) diff.nextStep = next.nextStep
    if (Object.keys(diff).length === 0) return null
    return `<state_delta>\n${JSON.stringify(diff)}\n</state_delta>`
  }

  /** Large windows (>=200K) tolerate full history far better than frequent mid-history KV-cache invalidations. */
  static resolveSoftMaskThreshold(limit: number, baseBudget: number): number {
    if (limit >= 200_000) return Math.floor(baseBudget * 0.65)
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

  /** Lightweight structural signature for verifying a precomputed summary still matches its message slice. */
  static computeSliceSignature(messages: readonly OpenAiMessage[]): string {
    return `${messages.length}:${messages.map(m => `${m.role}:${m.name || ''}:${m.tool_call_id || ''}:${m.tool_calls?.length || 0}`).join(',')}`
  }

  /** Finds a safe split index preserving at least keepRecentTokens in the exact tail without splitting tool call/result pairs. */
  static computeRecentTailSplit(
    messages: OpenAiMessage[],
    keepRecentTokens = ContextCompactor.KEEP_RECENT_TOKENS,
    meta?: AttachmentResolutionMap
  ): number {
    if (messages.length <= 2) return -1
    let tailTokens = 0
    let split = messages.length
    for (let i = messages.length - 1; i >= 1; i--) {
      tailTokens += Math.ceil(this._messageChars(messages[i], meta) / 3.2)
      split = i
      if (tailTokens >= keepRecentTokens && messages[i].role !== 'tool') break
    }
    while (split > 1 && messages[split].role === 'tool') split--
    return split > 1 ? split : -1
  }

  private static isMaskedToolContent(content: string): boolean {
    return content.startsWith('[masked tool=') || (content.startsWith('[Результат ') && content.includes('скрыт'))
  }

  private static countMaskableToolOutputs(messages: OpenAiMessage[], keepRecentTools = 6): number {
    const toolIndices: number[] = []
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === 'tool' && messages[i].name !== 'stage_message') toolIndices.push(i)
    }
    if (toolIndices.length <= keepRecentTools) return 0
    const cutoff = toolIndices.length - keepRecentTools
    let count = 0
    for (let i = 0; i < cutoff; i++) {
      const msg = messages[toolIndices[i]]
      if (typeof msg.content !== 'string' || msg.content.length <= 350) continue
      if (this.isMaskedToolContent(msg.content)) continue
      count++
    }
    return count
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

  static async compactAsync(messages: OpenAiMessage[], options: CompactorOptions = {}): Promise<OpenAiMessage[]> {
    const preservePrefix = options.preserveExistingPrefix === true
    if (!preservePrefix) {
      messages = this.withTaskState(messages, options.taskState)
    }
    // Summarize older turns before enforcing a message-count limit; dropping them
    // here silently erased earlier user requests even when the context still fit.
    const historyLimit = options.maxHistoryMessages ?? this.DEFAULT_MAX_HISTORY_MESSAGES
    const overHistoryLimit = historyLimit > 0 && messages.length > historyLimit && !!options.summarize
    const meta = options.attachmentMeta
    const limit = options.maxContextTokens ?? (typeof options.contextLength === 'number' ? options.contextLength : DEFAULT_MODEL_CONTEXT_LENGTH)
    const reserve = Math.max(Math.floor(limit * 0.2), typeof options.maxTokens === 'number' ? options.maxTokens : 0)
    // The provider receives tool schemas on every request too.
    const schemaTokens = typeof options.toolSchemaTokens === 'number' ? options.toolSchemaTokens : 0
    const baseBudget = Math.max(1, limit - reserve - schemaTokens)
    const initialTokens = this._estimateTokens(messages, meta)
    const softMaskThreshold = this.resolveSoftMaskThreshold(limit, baseBudget)
    if (!options.force && !overHistoryLimit && initialTokens <= softMaskThreshold) return messages.map(m => ({ ...m }))

    // For large context windows, mask stale tool bodies only in larger waves (>= 12)
    // once over the window-aware threshold to preserve KV/prefix cache across rounds.
    if (!options.force && !overHistoryLimit && initialTokens <= baseBudget) {
      if (this.countMaskableToolOutputs(messages, 6) < 12) return messages.map(m => ({ ...m }))
      return this.maskStaleToolOutputs(messages, 6)
    }
    if (preservePrefix) {
      messages = this.withTaskState(messages, options.taskState)
    }

    // When forced after a provider context-limit rejection, target a tighter budget
    // so compaction actually shrinks the payload even if our token estimate was optimistic.
    const budget = options.force && initialTokens <= baseBudget
      ? Math.max(1, Math.floor(initialTokens * 0.7))
      : baseBudget

    // Cheap deterministic observation masking first: drop stale tool bodies before paying for LLM summarization.
    const masked = this.maskStaleToolOutputs(messages, 4)
    if (!options.force && !overHistoryLimit && this._estimateTokens(masked, meta) <= budget) {
      return masked
    }

    const userIndexes = masked.map((m, i) => this.isRealUserMessage(m) ? i : -1).filter(i => i >= 0)
    // Keep two recent turns when they fit; otherwise preserve the latest one.
    const candidate = userIndexes.length >= 3 ? userIndexes[userIndexes.length - 2] : undefined
    const split = candidate !== undefined && this._estimateTokens([masked[0], ...masked.slice(candidate)], meta) < budget * 0.6
      ? candidate : userIndexes[userIndexes.length - 1]
    let result = masked.map(m => ({ ...m }))
    const expandAttachmentsForSummary = ({ responsesOutput: _responsesOutput, reasoning_content: _reasoningContent, content: originalContent, ...msg }: OpenAiMessage): OpenAiMessage => {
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
    const truncateMessageForSummary = (message: OpenAiMessage, maxContentChars: number): void => {
      if (typeof message.content === 'string' && message.content.length > maxContentChars) {
        const keep = Math.max(80, maxContentChars)
        const head = Math.ceil(keep / 2); const tail = Math.floor(keep / 2)
        message.content = `${message.content.slice(0, head)}\n[Содержимое усечено перед резюмированием.]\n${tail ? message.content.slice(-tail) : ''}`
      } else if (Array.isArray(message.content)) {
        const keep = Math.max(80, maxContentChars)
        const head = Math.ceil(keep / 2); const tail = Math.floor(keep / 2)
        message.content = message.content.map((part) => {
          if (part.type === 'text' && typeof part.text === 'string' && part.text.length > maxContentChars) {
            return {
              ...part,
              text: `${part.text.slice(0, head)}\n[Содержимое усечено перед резюмированием.]\n${tail ? part.text.slice(-tail) : ''}`
            }
          }
          return part
        })
      }
      if (message.tool_calls?.length) {
        message.tool_calls = message.tool_calls.map((tc) =>
          tc.function.arguments && tc.function.arguments.length > maxContentChars
            ? {
                ...tc,
                function: { ...tc.function, arguments: `${tc.function.arguments.slice(0, Math.max(60, maxContentChars))}...` }
              }
            : tc
        )
      }
    }
    const callSummarizer = async (chunk: OpenAiMessage[]): Promise<string> => {
      let summary: string
      try { summary = (await options.summarize!(chunk)).trim() }
      catch (error) {
        const detail = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 300) : ''
        throw new Error(`Не удалось выполнить резюмирование контекста. История сохранена.${detail ? ` Причина: ${detail}` : ' Повторите запрос.'}`)
      }
      if (!summary) throw new Error('Не удалось выполнить резюмирование контекста: модель вернула пустой ответ.')
      return summary
    }
    const precomputed = options.precomputedSummary as { splitIndex: number; summary: string; sliceSignature?: string } | undefined
    const summarize = async (oldMessages: OpenAiMessage[], precomputedText?: string): Promise<string> => {
      if (precomputedText && precomputedText.trim()) return precomputedText.trim()
      if (!options.summarize) throw new Error('Не удалось выполнить резюмирование контекста.')
      // The summarizer is another model request with its own context limit.
      // Shrink tool outputs first, then other oversized messages, and chunk if still above budget.
      const input = oldMessages
        .filter(m => m.name !== this.RUNTIME_CONTEXT_NAME)
        .map(expandAttachmentsForSummary)
        .filter(m => m.name !== this.TOOL_ATTACHMENTS_NAME || !Array.isArray(m.content) || m.content.length > 0)
      const inputBudget = typeof options.summaryInputBudgetTokens === 'number' ? options.summaryInputBudgetTokens : undefined
      if (inputBudget === undefined) {
        return callSummarizer(input)
      }
      const maxChars = Math.max(512, Math.floor(inputBudget * 3.2))
      let currentJsonLen = JSON.stringify(input).length
      for (const message of input) {
        if (currentJsonLen <= maxChars) break
        if (message.role !== 'tool' || typeof message.content !== 'string') continue
        const prevContent = message.content
        const overflow = currentJsonLen - maxChars
        const keep = Math.max(0, prevContent.length - overflow - 150)
        if (keep >= prevContent.length) continue
        const head = Math.ceil(keep / 2); const tail = Math.floor(keep / 2)
        message.content = `${prevContent.slice(0, head)}\n[Результат усечён перед резюмированием.]\n${tail ? prevContent.slice(-tail) : ''}`
        currentJsonLen -= JSON.stringify(prevContent).length - JSON.stringify(message.content).length
      }
      if (currentJsonLen <= maxChars) {
        return callSummarizer(input)
      }
      // Shrink any individual oversized messages so every single item fits inside a chunk.
      const perMessageCap = Math.max(200, Math.floor(maxChars * 0.45))
      for (const message of input) {
        if (JSON.stringify(message).length > perMessageCap) {
          truncateMessageForSummary(message, perMessageCap)
        }
      }
      if (JSON.stringify(input).length <= maxChars) {
        return callSummarizer(input)
      }
      // Chunked incremental summarization for very long histories (hundreds of messages).
      const chunkBudget = Math.max(512, Math.floor(maxChars * 0.85))
      let runningSummary = ''
      let idx = 0
      while (idx < input.length) {
        const chunk: OpenAiMessage[] = runningSummary
          ? [{ role: 'user', name: this.SUMMARY_NAME, content: `Предыдущее резюме диалога:\n${runningSummary}` }]
          : []
        let chunkLen = JSON.stringify(chunk).length
        while (idx < input.length) {
          const item = input[idx]
          const itemLen = JSON.stringify(item).length + 2
          if (chunk.length > (runningSummary ? 1 : 0) && chunkLen + itemLen > chunkBudget) break
          if (chunkLen + itemLen > maxChars && chunk.length === 0) {
            truncateMessageForSummary(item, Math.max(120, Math.floor(chunkBudget * 0.6)))
          }
          chunk.push(item)
          chunkLen += JSON.stringify(item).length + 2
          idx++
          if (chunkLen >= chunkBudget) break
        }
        runningSummary = await callSummarizer(chunk)
        if (runningSummary.length > Math.floor(maxChars * 0.35)) {
          runningSummary = runningSummary.slice(0, Math.floor(maxChars * 0.35))
        }
      }
      return runningSummary
    }
    const canUsePrecomputed = Boolean(
      precomputed &&
      precomputed.splitIndex > 1 &&
      precomputed.splitIndex < masked.length &&
      precomputed.summary.trim() &&
      masked[precomputed.splitIndex].role !== 'tool' &&
      (!precomputed.sliceSignature ||
        this.computeSliceSignature(
          masked.slice(1, precomputed.splitIndex).filter(m => m.name !== this.RUNTIME_CONTEXT_NAME)
        ) === precomputed.sliceSignature)
    )
    if (canUsePrecomputed && precomputed) {
      const runtimeBeforeSplit = masked.slice(1, precomputed.splitIndex).findLast(m => m.name === this.RUNTIME_CONTEXT_NAME)
      result = [
        masked[0],
        { role: 'user', name: this.SUMMARY_NAME, content: `${this.HISTORY_SUMMARY_PREFIX}${precomputed.summary.trim()}` },
        ...(runtimeBeforeSplit ? [{ ...runtimeBeforeSplit }] : []),
        ...masked.slice(precomputed.splitIndex)
      ]
    } else if (split !== undefined && split > 1) {
      const runtimeBeforeSplit = masked.slice(1, split).findLast(m => m.name === this.RUNTIME_CONTEXT_NAME)
      const oldSlice = masked.slice(1, split).filter(m => m.name !== this.RUNTIME_CONTEXT_NAME)
      if (oldSlice.length > 0) {
        const summary = await summarize(oldSlice)
        result = [
          masked[0],
          { role: 'user', name: this.SUMMARY_NAME, content: `${this.HISTORY_SUMMARY_PREFIX}${summary}` },
          ...(runtimeBeforeSplit ? [{ ...runtimeBeforeSplit }] : []),
          ...masked.slice(split)
        ]
      }
    }
    if (this._estimateTokens(result, meta) > budget) {
      const latestUser = result.findLastIndex(m => this.isRealUserMessage(m))
      const lastCall = result.findLastIndex(m => m.role === 'assistant' && !!m.tool_calls?.length)
      if (lastCall > latestUser + 1) {
        const summary = await summarize(result.slice(latestUser + 1, lastCall))
        result.splice(latestUser + 1, lastCall - latestUser - 1, {
          role: 'user', name: this.SUMMARY_NAME, content: `${this.ACTION_SUMMARY_PREFIX}${summary}`
        })
      }
    }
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
        const oldSlice = result.slice(1, latestUser).filter(m => m.name !== this.RUNTIME_CONTEXT_NAME)
        if (oldSlice.length > 0 && !(oldSlice.length === 1 && oldSlice[0].name === this.SUMMARY_NAME)) {
          const summary = await summarize(oldSlice)
          result = [
            result[0],
            { role: 'user', name: this.SUMMARY_NAME, content: `${this.HISTORY_SUMMARY_PREFIX}${summary}` },
            ...result.slice(latestUser)
          ]
        }
      }
      totalChars = this._estimateChars(result, meta)
      for (let i = 1; i < result.length; i++) {
        const excessChars = totalChars - budgetChars
        if (excessChars <= 0) break
        const message = result[i]
        if (message.name === this.RUNTIME_CONTEXT_NAME) continue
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
    result = this.withTaskState(result, options.taskState, true)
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

