import { createHash } from 'crypto'
import type { OpenAiMessage } from '../../core/ContextCompactor'
import type { OpenAiToolDefinition } from './types'
import { buildZipplyCacheEnvelope, buildZipplySessionKey, replaceInlineImagesWithCacheRefs } from './zipplyContextCache'

export async function prepareManagedCache(args: {
  messages: OpenAiMessage[]; baseUrl: string; transport: typeof fetch; headers: Record<string,string>;
  signal: AbortSignal; account?: string; sessionId: string; model: string;
  tools?: OpenAiToolDefinition[]; forceFull: boolean
}) {
  // Media references are an optimization. A stalled upload must not consume
  // the generation timeout. Keep the original inline image on timeout.
  const uploadSignal = AbortSignal.any([args.signal, AbortSignal.timeout(8000)])
  const messages = await replaceInlineImagesWithCacheRefs(args.messages, args.baseUrl, args.transport,
    args.headers, uploadSignal, undefined, args.account)
  args.signal.throwIfAborted()
  const sessionKey = JSON.stringify([args.account, buildZipplySessionKey(args.baseUrl, args.sessionId, args.model)])
  const envelope = buildZipplyCacheEnvelope({
    sessionKey, sessionId:createHash('sha256').update(sessionKey).digest('hex'),
    messages, tools:args.tools, forceFull:args.forceFull
  })
  return { messages, sessionKey, envelope }
}
