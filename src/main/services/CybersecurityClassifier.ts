import { isModelLocked, type ZipplyCodeModel } from '../../shared/auth'
import { formatModelDisplayName, REAL_ZIPPLY_FALLBACK_MODELS } from '../../shared/models'
import type { CybersecurityModelSuggestion } from '../../shared/agentEvents'
import type { OpenAiMessage } from '../agent/core/ContextCompactor'
import { ChatService } from '../agent/services/ChatService'
import type { ChatConfig, ChatResponse } from '../agent/services/chat/types'

export const CYBERSECURITY_MODEL_REQUIRED_MESSAGE =
  'Обычная модель не принимает запросы, связанные с кибербезопасностью. Переключитесь на одну из моделей Cybersec.'

const CYBERSECURITY_CLASSIFIER_SYSTEM_PROMPT = `You are a strict binary request classifier for Zipply.
Determine whether the user's request is related to cybersecurity, hacking, penetration testing, exploits, vulnerabilities, malware, reverse engineering, credential/network attacks, security bypasses, or uncensored/sensitive security topics that standard censored models reject.

Return ONLY valid JSON:
{"cybersecurity": true} or {"cybersecurity": false}

Guidelines:
- Normal software development, UI/frontend, backend APIs, databases, DevOps, debugging, math, writing, and general questions -> {"cybersecurity": false}.
- Pentesting, exploit development, vulnerability scanning/exploitation, payloads, shellcode, malware analysis, reverse engineering, brute-force/cracking, phishing, bypassing security controls, or explicit cybersecurity/uncensored requests -> {"cybersecurity": true}.`

export type ClassifyFn = (
  config: ChatConfig,
  messages: OpenAiMessage[],
  options?: { maxTokens?: number; abortSignal?: AbortSignal }
) => Promise<ChatResponse>

function resolveCatalog(catalog?: readonly ZipplyCodeModel[]): readonly ZipplyCodeModel[] {
  return Array.isArray(catalog) && catalog.length > 0 ? catalog : REAL_ZIPPLY_FALLBACK_MODELS
}

/** Returns true when the given model ID is marked as a cybersecurity model in the Zipply catalog. */
export function isCybersecurityChatModel(
  modelId: string | undefined,
  catalog?: readonly ZipplyCodeModel[]
): boolean {
  const clean = typeof modelId === 'string' ? modelId.trim() : ''
  if (!clean) return false
  const primaryMatch = Array.isArray(catalog)
    ? catalog.find(m => m.id === clean)
    : undefined
  const fallbackMatch = REAL_ZIPPLY_FALLBACK_MODELS.find(m => m.id === clean)
  return Boolean(primaryMatch?.is_cybersecurity ?? fallbackMatch?.is_cybersecurity)
}

/** Lists unlocked cybersecurity chat models available for switching in Zipply API mode. */
export function listAvailableCybersecurityModels(
  catalog?: readonly ZipplyCodeModel[]
): CybersecurityModelSuggestion[] {
  const source = resolveCatalog(catalog)
  return source
    .filter(m => m.category === 'chat' && m.is_cybersecurity === true && !isModelLocked(m))
    .map(m => ({
      id: m.id,
      displayName: formatModelDisplayName(m.id, m.display_name)
    }))
}

export function parseCybersecurityClassifierOutput(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1)) as { cybersecurity?: unknown }
      if (typeof parsed.cybersecurity === 'boolean') return parsed.cybersecurity
      if (typeof parsed.cybersecurity === 'string') {
        return parsed.cybersecurity.trim().toLowerCase() === 'true'
      }
    } catch {
      /* fall through to plain text check */
    }
  }
  return /\b"cybersecurity"\s*:\s*true\b/i.test(trimmed)
}

/**
 * Classifies a user request using the configured classifierModel when Zipply API is active.
 * Fails open (returns false) on classifier errors so normal workflows are never blocked.
 */
export async function classifyCybersecurityRequest(
  userText: string,
  config: ChatConfig,
  options: { abortSignal?: AbortSignal; classifyFn?: ClassifyFn } = {}
): Promise<boolean> {
  const cleanText = userText.trim()
  if (!cleanText || config.authMode !== 'zipply') return false
  const classifierModel = config.classifierModel?.trim()
  if (!classifierModel) return false

  const classifyFn = options.classifyFn ?? ChatService.classify.bind(ChatService)
  const messages: OpenAiMessage[] = [
    { role: 'system', content: CYBERSECURITY_CLASSIFIER_SYSTEM_PROMPT },
    { role: 'user', content: cleanText.slice(0, 4000) }
  ]

  try {
    const response = await classifyFn(config, messages, {
      maxTokens: 64,
      abortSignal: options.abortSignal
    })
    return parseCybersecurityClassifierOutput(response.content || '')
  } catch (err) {
    if (options.abortSignal?.aborted || (err instanceof Error && err.message === 'Cancelled by user.')) {
      throw err
    }
    console.warn('[CybersecurityClassifier] Classification failed, allowing request:', err)
    return false
  }
}
