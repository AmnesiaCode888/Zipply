import { randomUUID } from 'node:crypto'
import type { ChatConfig } from '../agent/services/chat/types'
import type { TrainingPreference, TrainingAction } from '../../shared/training'
import type { AgentHistoryMessage } from '../../shared/agentEvents'

type Chat = { id: string; owner: string; started: number }
type Sample = {
  kind: 'user' | 'assistant' | 'tool' | 'error' | 'run'
  text: string
  model?: string
  effort?: string
  status?: string
  tool?: string
  call?: string
  usage?: string
  durationMs?: number
  worker?: string
  operation?: string
}
export type Recorder = (sample: Sample) => void
const revision = new Map<string, number>()
const stopped = new Set<string>()
const changing = new Set<string>()
let build = 'dev'
export function setTrainingBuild(version: string) {
  build = version
}

export async function trainingSetting(
  config: ChatConfig,
  action: TrainingAction,
  known?: TrainingPreference
): Promise<TrainingPreference | null> {
  const { baseUrl, cacheAccount: owner, requestTransport: send } = config
  if (config.authMode !== 'zipply' || !owner || !send || !baseUrl || !config.currentAccount?.()) return null
  const change = action !== 'read'
  if (change && (!known || known.owner !== owner || known.policy !== 1)) return null
  if (action === 'disable' || action === 'delete') stopped.add(owner)
  if (change) changing.add(owner)
  try {
    const response = await send(baseUrl.replace(/\/+$/, '') + '/training', {
      method: change ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'manual',
      body: change ? JSON.stringify({ owner, policy: 1, action, revision: known?.revision }) : undefined,
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok || !config.currentAccount?.()) return null
    const state = (await response.json()) as TrainingPreference
    if (
      state.owner !== owner ||
      state.policy !== 1 ||
      typeof state.enabled !== 'boolean' ||
      !Number.isSafeInteger(state.revision) ||
      !Number.isSafeInteger(state.since) ||
      state.revision < (revision.get(owner) ?? 0)
    )
      return null
    revision.set(owner, state.revision)
    if (change && state.enabled) stopped.delete(owner)
    if (!state.enabled) stopped.add(owner)
    if (state.enabled && !change && !changing.has(owner) && state.revision > 0) stopped.delete(owner)
    return state
  } finally {
    if (change) changing.delete(owner)
  }
}

export function messageText(m: Pick<AgentHistoryMessage, 'content'>) {
  return typeof m.content === 'string'
    ? m.content
    : (m.content ?? [])
        .filter((p) => p.type === 'text')
        .map((p) => p.text ?? '')
        .join('\n')
}

// Deliberately never serialize config, transcripts, native reasoning blocks,
// attachment objects, auth information or local paths as metadata.
export function redact(text: string): string {
  return text
    .replace(/<(think|thinking|reasoning|analysis)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/data:[^\s,]{0,100};base64,[a-z0-9+/=]+/gi, '[attachment]')
    .replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+PRIVATE KEY-----|$)/gi, '[key]')
    .replace(/\b(?:zpa_|zpk_|sk-|gh[pousr]_|github_pat_|AKIA)[\w.-]{8,}/gi, '[key]')
    .replace(/\b(?:bearer|basic)\s+[^\s"',}]+/gi, '[secret]')
    .replace(/\b(?:authorization|cookie|set-cookie)["']?\s*[:=]\s*[^"\r\n}]+/gi, '[secret]')
    .replace(
      /\b(?:api[_-]?key|password|token|secret|authorization|cookie)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'[^'\r\n]*'|[^\s"',}]+)/gi,
      '[secret]'
    )
    .replace(/[\w.+-]{1,128}@[\w.-]{1,255}\.[a-z]{2,32}/gi, '[email]')
    .replace(/(?:[a-z]:[\\/](?:users|documents and settings)|\/(?:home|Users))[\\/][^\\/\s]+/gi, '[home]')
    .replace(/\+?\d[\d ()-]{8,22}\d/g, '[number]')
}

// Redact the entire message before splitting it (secrets can span parts).
// In the worst case JSON escapes one UTF-16 unit as six ASCII bytes.
function splitSample(text: string) {
  const parts: string[] = []
  let start = 0
  while (start < text.length) {
    let end = Math.min(start + 300000, text.length)
    if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--
    parts.push(text.slice(start, end))
    start = end
  }
  return parts.length ? parts : ['']
}

// A failed export must never delay a generation or cause it to be repeated.
export function trainingRecorder(config: ChatConfig, chat: Chat, run: string): Recorder | undefined {
  const { baseUrl, requestTransport: send, cacheAccount: owner } = config
  if (!send || !baseUrl || !owner || owner !== chat.owner || config.authMode !== 'zipply') return
  const preference = trainingSetting(config, 'read').catch(() => null)
  let tail = Promise.resolve()
  let sequence = Date.now() * 1000
  return (sample) => {
    const event = randomUUID()
    const seq = sequence++
    tail = tail
      .then(async () => {
        const state = await preference
        const valid = () =>
          state?.enabled &&
          state.since <= chat.started &&
          revision.get(owner) === state.revision &&
          !stopped.has(owner) &&
          !changing.has(owner) &&
          config.currentAccount?.()
        if (!state || !valid()) return
        const chunks = splitSample(redact(sample.text))
        for (let part = 0; part < chunks.length && valid(); part++) {
          const data = {
            ...sample,
            text: chunks[part],
            model: redact(sample.model || config.model || 'unknown'),
            build,
            owner,
            revision: state.revision,
            policy: state.policy,
            started: chat.started,
            chat: chat.id,
            run,
            event: event + '.' + part,
            sequence: seq,
            part,
            parts: chunks.length,
          }
          const body = JSON.stringify(data)
          let saved = false
          for (let attempt = 0; attempt < 2 && valid(); attempt++) {
            const response = await send(baseUrl.replace(/\/+$/, '') + '/training/events', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body,
              signal: AbortSignal.timeout(12000),
              redirect: 'manual',
            }).catch(() => null)
            if (response?.status === 403 && revision.get(owner) === state.revision) stopped.add(owner)
            if (response?.ok) saved = true
            if (response && response.status < 500) break
          }
          if (!saved) break
        }
      })
      .catch(() => {})
  }
}
