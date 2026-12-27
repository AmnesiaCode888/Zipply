import { createHash } from 'crypto'
import type { OpenAiMessage } from '../../core/ContextCompactor'
import type { OpenAiToolDefinition } from './types'
import { buildZipplyCacheEnvelope, buildZipplySessionKey, replaceInlineImagesWithCacheRefs } from './zipplyContextCache'

export async function prepareManagedCache(args: {
  messages: OpenAiMessage[]; baseUrl: string; transport: typeof fetch; headers: Record<string,string>;
  signal: AbortSignal; account?: string; sessionId: string; model: string;
  tools?: OpenAiToolDefinition[]; forceFull: boolean
}) {
  const messages = await replaceInlineImagesWithCacheRefs(args.messages, args.baseUrl, args.transport,
    args.headers, args.signal, undefined, args.account)
  const sessionKey = JSON.stringify([args.account, buildZipplySessionKey(args.baseUrl, args.sessionId, args.model)])
  const envelope = buildZipplyCacheEnvelope({
    sessionKey, sessionId:createHash('sha256').update(sessionKey).digest('hex'),
    messages, tools:args.tools, forceFull:args.forceFull
  })
  return { messages, sessionKey, envelope }
}
