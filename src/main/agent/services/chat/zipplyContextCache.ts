import { createHash } from 'crypto'
import type { OpenAiMessage } from '../../core/ContextCompactor'
import type { OpenAiToolDefinition } from './types'

const DATA_IMAGE_RE = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i
const MIN_MEDIA_CACHE_BYTES = 4096
const MAX_CACHED_SESSIONS = 50
const MAX_MEDIA_REFS = 256
interface Upload {
  controller: AbortController
  result: Promise<string | null>
  users: number
}
const activeUploads = new WeakMap<ZipplyCacheState, Map<string, Upload>>()
const DEFAULT_TTL_MS = 72 * 3_600_000

interface SessionCacheEntry {
  key: string
  sessionId: string
  serverHash: string
  count: number
  localPrefixHash: string
  toolsHash: string
  expiresAt: number
}

export interface ZipplyCacheState {
  sessions: Map<string, SessionCacheEntry>
  mediaBySha: Map<string, { ref: string; expiresAt: number }>
}

const defaultState: ZipplyCacheState = {
  sessions: new Map(),
  mediaBySha: new Map()
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function pruneSessions(state: ZipplyCacheState, now: number): void {
  for (const [k, v] of state.sessions) {
    if (v.expiresAt <= now) state.sessions.delete(k)
  }
  while (state.sessions.size > MAX_CACHED_SESSIONS) {
    const oldestKey = state.sessions.keys().next().value
    if (!oldestKey) break
    state.sessions.delete(oldestKey)
  }
}

export function clearZipplyContextCache(state: ZipplyCacheState = defaultState): void {
  state.sessions.clear()
  state.mediaBySha.clear()
  for (const upload of activeUploads.get(state)?.values() ?? []) upload.controller.abort()
  activeUploads.delete(state)
}

export function invalidateZipplySessionCache(
  sessionKey: string,
  state: ZipplyCacheState = defaultState
): void {
  state.sessions.delete(sessionKey)
}

export function buildZipplySessionKey(baseUrl: string, sessionId: string, model: string): string {
  return `${baseUrl.replace(/\/+$/, '')}::${model}::${sessionId}`
}

async function uploadMediaBlob(
  url: string,
  dataBase64: string,
  mime: string,
  transport: typeof fetch,
  headers: Record<string, string>,
  signal: AbortSignal,
  state: ZipplyCacheState,
  sha: string
): Promise<string | null> {
  const now = Date.now()
  try {
    const res = await transport(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mime: mime === 'image/jpg' ? 'image/jpeg' : mime, dataBase64 }),
      signal
    })
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      return null
    }
    const json = (await res.json()) as { ref?: unknown; expiresAt?: unknown }
    if (typeof json?.ref === 'string' && json.ref.startsWith('zipply-cache:')) {
      const expiresAt = typeof json.expiresAt === 'number' ? json.expiresAt : now + DEFAULT_TTL_MS
      if (signal.aborted || expiresAt <= Date.now()) return null
      state.mediaBySha.set(sha, { ref: json.ref, expiresAt })
      while (state.mediaBySha.size > MAX_MEDIA_REFS) {
        state.mediaBySha.delete(state.mediaBySha.keys().next().value!)
      }
      return json.ref
    }
    return null
  } catch {
    return null
  }
}

async function mediaRef(
  state: ZipplyCacheState, scope: string, url: string, data: string, mime: string,
  transport: typeof fetch, headers: Record<string, string>, signal?: AbortSignal
): Promise<string | null> {
  if (signal?.aborted) return null
  const key = hashText(JSON.stringify([scope, url, mime, hashText(data)]))
  const cached = state.mediaBySha.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.ref
  const pending = activeUploads.get(state) ?? new Map<string, Upload>()
  activeUploads.set(state, pending)
  let upload = pending.get(key)
  if (!upload) {
    const controller = new AbortController()
    const result = uploadMediaBlob(url, data, mime, transport, headers, controller.signal, state, key)
      .finally(() => { if (pending.get(key)?.controller === controller) pending.delete(key) })
    upload = { controller, result, users: 0 }
    pending.set(key, upload)
  }
  upload.users++
  let abort: (() => void) | undefined
  try {
    if (!signal) return await upload.result
    const cancelled = new Promise<null>(resolve => {
      abort = () => resolve(null)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    return await Promise.race([upload.result, cancelled])
  } finally {
    if (abort) signal?.removeEventListener('abort', abort)
    if (--upload.users === 0 && pending.get(key) === upload) {
      pending.delete(key)
      upload.controller.abort()
    }
  }
}

export async function replaceInlineImagesWithCacheRefs(
  messages: OpenAiMessage[],
  baseUrl: string,
  transport: typeof fetch,
  headers: Record<string, string>,
  signal?: AbortSignal,
  state: ZipplyCacheState = defaultState,
  account?: string
): Promise<OpenAiMessage[]> {
  const credentials = new Headers(headers)
  const scope = hashText(JSON.stringify([account, credentials.get('authorization'), credentials.get('x-api-key')]))
  const now = Date.now()
  for (const [key, entry] of state.mediaBySha) {
    if (entry.expiresAt <= now) state.mediaBySha.delete(key)
  }
  const mediaUrl = `${baseUrl.replace(/\/+$/, '')}/cache/media`
  let changed = false
  const out = await Promise.all(
    messages.map(async msg => {
      if (!Array.isArray(msg.content)) return msg
      let partChanged = false
      const parts = await Promise.all(
        msg.content.map(async part => {
          if (!part || typeof part !== 'object') return part
          if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
            const m = DATA_IMAGE_RE.exec(part.image_url.url)
            if (m && m[2].length >= MIN_MEDIA_CACHE_BYTES) {
              const ref = await mediaRef(state, scope, mediaUrl, m[2], m[1].toLowerCase(), transport, headers, signal)
              if (ref) {
                partChanged = true
                return { ...part, image_url: { ...part.image_url, url: ref } }
              }
            }
          }
          return part
        })
      )
      if (!partChanged) return msg
      changed = true
      return { ...msg, content: parts }
    })
  )
  return changed ? out : messages
}

export function buildZipplyCacheEnvelope(
  params: {
    sessionKey: string
    sessionId: string
    messages: OpenAiMessage[]
    tools?: OpenAiToolDefinition[]
    forceFull?: boolean
  },
  state: ZipplyCacheState = defaultState
): {
  mode: 'full' | 'delta'
  zipply_cache: { sessionId: string; mode: 'full' | 'delta'; baseHash?: string; baseCount?: number }
  messages: OpenAiMessage[]
  includeTools: boolean
  nextLocalPrefixHash: string
  nextToolsHash: string
  nextCount: number
} {
  const now = Date.now()
  pruneSessions(state, now)
  const toolsHash = hashText(JSON.stringify(params.tools ?? []))
  const nextLocalPrefixHash = hashText(JSON.stringify(params.messages))
  const existing = !params.forceFull ? state.sessions.get(params.sessionKey) : undefined
  if (
    existing &&
    existing.expiresAt > now &&
    existing.toolsHash === toolsHash &&
    params.messages.length >= existing.count &&
    hashText(JSON.stringify(params.messages.slice(0, existing.count))) === existing.localPrefixHash
  ) {
    return {
      mode: 'delta',
      zipply_cache: {
        sessionId: params.sessionId,
        mode: 'delta',
        baseHash: existing.serverHash,
        baseCount: existing.count
      },
      messages: params.messages.slice(existing.count),
      includeTools: false,
      nextLocalPrefixHash,
      nextToolsHash: toolsHash,
      nextCount: params.messages.length
    }
  }
  return {
    mode: 'full',
    zipply_cache: { sessionId: params.sessionId, mode: 'full' },
    messages: params.messages,
    includeTools: true,
    nextLocalPrefixHash,
    nextToolsHash: toolsHash,
    nextCount: params.messages.length
  }
}

export function recordZipplyCacheResponse(
  sessionKey: string,
  sessionId: string,
  headers: Headers,
  localPrefixHash: string,
  toolsHash: string,
  state: ZipplyCacheState = defaultState
): void {
  const serverHash = headers?.get('x-zipply-cache-hash')?.trim()
  const rawCount = Number(headers?.get('x-zipply-cache-count') ?? NaN)
  const now = Date.now()
  const expiresAt = Number(headers?.get('x-zipply-cache-expires-at') ?? now + DEFAULT_TTL_MS)
  // Never extend a server-expired snapshot or retain the old prefix after a failed store.
  if (!serverHash || !Number.isSafeInteger(rawCount) || rawCount < 1 ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    state.sessions.delete(sessionKey)
    return
  }
  state.sessions.set(sessionKey, {
    key: sessionKey,
    sessionId,
    serverHash,
    count: rawCount,
    localPrefixHash,
    toolsHash,
    expiresAt: Math.min(expiresAt, now + DEFAULT_TTL_MS)
  })
}

// A missing snapshot and several missing pictures can expire together.
// Re-upload the images of that request together on the one full retry.
export function invalidateMediaRefs(messages: readonly OpenAiMessage[]): void {
  const refs = new Set<string>()
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      const url = part.type === 'image_url' && part.image_url?.url
      if (url && url.startsWith('zipply-cache:')) refs.add(url)
    }
  }
  for (const [hash, item] of defaultState.mediaBySha) {
    if (refs.has(item.ref)) defaultState.mediaBySha.delete(hash)
  }
}
