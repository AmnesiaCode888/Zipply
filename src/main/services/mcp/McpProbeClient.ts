declare const __APP_VERSION__: string | undefined
const clientVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.2.6.8'

import type { McpLastTestSummary, McpToolSummary } from '../../../shared/mcp'
import type { McpServerResolvedConfig } from './McpConfigStore'
import { collectInheritedEnv, spawnMcpStdio, terminateProcessTree } from './McpProcessUtils'

const DEFAULT_PROBE_TIMEOUT_MS = 10_000
const MAX_TOOL_PAGES = 10
const MAX_TOOLS_COLLECTED = 200

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number | string | null
  result?: Record<string, unknown>
  error?: { code?: number; message?: string }
}

function parseToolList(rawResult: Record<string, unknown> | undefined): {
  tools: McpToolSummary[]
  nextCursor?: string
} {
  const rawTools = Array.isArray(rawResult?.tools) ? rawResult.tools : []
  const tools: McpToolSummary[] = []
  for (const item of rawTools) {
    if (!item || typeof item !== 'object') continue
    const toolObj = item as Record<string, unknown>
    const name = typeof toolObj.name === 'string' ? toolObj.name.trim() : ''
    if (!name) continue
    const description = typeof toolObj.description === 'string' && toolObj.description.trim()
      ? toolObj.description.trim()
      : undefined
    const annotations = toolObj.annotations && typeof toolObj.annotations === 'object'
      ? (toolObj.annotations as Record<string, unknown>)
      : undefined
    tools.push({
      name,
      ...(description ? { description } : {}),
      readOnlyHint: annotations?.readOnlyHint === true
    })
  }
  const nextCursor = typeof rawResult?.nextCursor === 'string' && rawResult.nextCursor.trim()
    ? rawResult.nextCursor.trim()
    : undefined
  return { tools, nextCursor }
}

function extractSseJsonRpc(bodyText: string, expectedId: number): JsonRpcResponse | null {
  const blocks = bodyText.split(/\r?\n\r?\n/)
  let lastParsed: JsonRpcResponse | null = null
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
    if (dataLines.length === 0) continue
    const payload = dataLines.join('\n').trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const msg = JSON.parse(payload) as JsonRpcResponse
      lastParsed = msg
      if (msg.id === expectedId) return msg
    } catch {
      // Ignore malformed SSE event chunks
    }
  }
  return lastParsed
}

async function sendHttpRpc(
  url: string,
  headers: Record<string, string>,
  sessionId: string | undefined,
  body: Record<string, unknown>,
  signal: AbortSignal,
  isNotification = false
): Promise<{ json: JsonRpcResponse | null; sessionId?: string }> {
  const mergedHeaders = new Headers({
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  })
  for (const [k, v] of Object.entries(headers)) {
    mergedHeaders.set(k, v)
  }
  if (sessionId) {
    mergedHeaders.set('mcp-session-id', sessionId)
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: mergedHeaders,
    body: JSON.stringify(body),
    signal
  })

  if (response.status === 401 || response.status === 403) {
    throw new Error(`Ошибка авторизации HTTP ${response.status} — проверьте токен или заголовки.`)
  }
  if (!response.ok && !(isNotification && (response.status === 404 || response.status === 405))) {
    throw new Error(`Сервер ответил ошибкой HTTP ${response.status}.`)
  }

  const nextSessionId = response.headers.get('mcp-session-id') || sessionId
  if (isNotification || response.status === 202 || response.status === 204) {
    return { json: null, sessionId: nextSessionId }
  }

  const text = await response.text()
  if (!text.trim()) {
    return { json: null, sessionId: nextSessionId }
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase()
  const rpcId = typeof body.id === 'number' ? body.id : -1
  if (contentType.includes('text/event-stream') || text.includes('\ndata:') || text.startsWith('data:') || text.startsWith('event:')) {
    const parsedSse = extractSseJsonRpc(text, rpcId)
    if (!parsedSse) throw new Error('Не удалось прочитать SSE-ответ MCP-сервера.')
    return { json: parsedSse, sessionId: nextSessionId }
  }

  const parsedJson = JSON.parse(text) as JsonRpcResponse
  return { json: parsedJson, sessionId: nextSessionId }
}

async function probeHttp(config: McpServerResolvedConfig, timeoutMs: number): Promise<McpLastTestSummary> {
  if (!config.url) throw new Error('Не указан URL сервера.')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Таймаут подключения (10 сек).')), timeoutMs)
  try {
    const initRes = await sendHttpRpc(
      config.url,
      config.headers,
      undefined,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'Zipply', version: clientVersion }
        }
      },
      controller.signal
    )
    if (initRes.json?.error) {
      throw new Error(initRes.json.error.message || 'MCP handshake отклонён сервером.')
    }

    const serverInfo = initRes.json?.result?.serverInfo as Record<string, unknown> | undefined
    const serverName = typeof serverInfo?.name === 'string' ? serverInfo.name : undefined
    const serverVersion = typeof serverInfo?.version === 'string' ? serverInfo.version : undefined

    await sendHttpRpc(
      config.url,
      config.headers,
      initRes.sessionId,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      controller.signal,
      true
    ).catch(() => {})

    const tools: McpToolSummary[] = []
    let cursor: string | undefined
    let reqId = 2
    for (let page = 0; page < MAX_TOOL_PAGES && tools.length < MAX_TOOLS_COLLECTED; page++) {
      const listRes = await sendHttpRpc(
        config.url,
        config.headers,
        initRes.sessionId,
        {
          jsonrpc: '2.0',
          id: reqId++,
          method: 'tools/list',
          ...(cursor ? { params: { cursor } } : {})
        },
        controller.signal
      )
      if (listRes.json?.error) {
        throw new Error(listRes.json.error.message || 'Сервер отклонил запрос tools/list.')
      }
      const parsed = parseToolList(listRes.json?.result)
      for (const tool of parsed.tools) {
        tools.push(tool)
        if (tools.length >= MAX_TOOLS_COLLECTED) break
      }
      if (!parsed.nextCursor) break
      cursor = parsed.nextCursor
    }

    return {
      status: 'connected',
      testedAt: Date.now(),
      ...(serverName ? { serverName } : {}),
      ...(serverVersion ? { serverVersion } : {}),
      toolCount: tools.length,
      tools
    }
  } finally {
    clearTimeout(timer)
  }
}

async function probeStdio(config: McpServerResolvedConfig, timeoutMs: number): Promise<McpLastTestSummary> {
  if (!config.command) throw new Error('Не указана команда запуска.')
  const mergedEnv = collectInheritedEnv(config.env)

  const child = spawnMcpStdio(config.command, config.args, mergedEnv, config.cwd)
  let stdoutBuf = ''
  let stderrTail = ''
  const waiters = new Map<number, { resolve: (msg: JsonRpcResponse) => void; reject: (err: Error) => void }>()

  const rejectAll = (err: Error): void => {
    for (const waiter of waiters.values()) waiter.reject(err)
    waiters.clear()
  }

  child.on('error', (err) => rejectAll(new Error(`Не удалось запустить процесс: ${err.message}`)))
  child.stdin.on('error', rejectAll)
  child.stdout.on('error', rejectAll)
  child.stderr.on('error', rejectAll)
  child.on('exit', (code) => {
    const suffix = stderrTail.trim() ? `: ${stderrTail.trim().slice(-240)}` : ''
    rejectAll(new Error(`Процесс завершился (код ${code ?? 'null'})${suffix}`))
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-1000)
  })
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8')
    const lines = stdoutBuf.split(/\r?\n/)
    stdoutBuf = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const msg = JSON.parse(trimmed) as JsonRpcResponse
        if (typeof msg.id === 'number') {
          const waiter = waiters.get(msg.id)
          if (waiter) {
            waiters.delete(msg.id)
            waiter.resolve(msg)
          }
        }
      } catch {
        // Non-JSON log output on stdout before JSON-RPC response
      }
    }
  })

  const callStdioRpc = (id: number, method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id)
        const suffix = stderrTail.trim() ? ` (${stderrTail.trim().slice(-200)})` : ''
        reject(new Error(`Таймаут ответа "${method}"${suffix}`))
      }, timeoutMs)
      waiters.set(id, {
        resolve: (msg) => {
          clearTimeout(timer)
          resolve(msg)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        }
      })
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })
      child.stdin.write(`${payload}\n`)
    })

  try {
    const initRes = await callStdioRpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'Zipply', version: clientVersion }
    })
    if (initRes.error) {
      throw new Error(initRes.error.message || 'MCP handshake отклонён сервером.')
    }
    const serverInfo = initRes.result?.serverInfo as Record<string, unknown> | undefined
    const serverName = typeof serverInfo?.name === 'string' ? serverInfo.name : undefined
    const serverVersion = typeof serverInfo?.version === 'string' ? serverInfo.version : undefined

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)

    const tools: McpToolSummary[] = []
    let cursor: string | undefined
    let reqId = 2
    for (let page = 0; page < MAX_TOOL_PAGES && tools.length < MAX_TOOLS_COLLECTED; page++) {
      const listRes = await callStdioRpc(reqId++, 'tools/list', cursor ? { cursor } : undefined)
      if (listRes.error) {
        throw new Error(listRes.error.message || 'Сервер отклонил запрос tools/list.')
      }
      const parsed = parseToolList(listRes.result)
      for (const tool of parsed.tools) {
        tools.push(tool)
        if (tools.length >= MAX_TOOLS_COLLECTED) break
      }
      if (!parsed.nextCursor) break
      cursor = parsed.nextCursor
    }

    return {
      status: 'connected',
      testedAt: Date.now(),
      ...(serverName ? { serverName } : {}),
      ...(serverVersion ? { serverVersion } : {}),
      toolCount: tools.length,
      tools
    }
  } finally {
    await terminateProcessTree(child)
  }
}

/** Performs a lightweight one-shot MCP initialize + tools/list probe on explicit user request. */
export async function probeMcpServer(
  config: McpServerResolvedConfig,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
): Promise<McpLastTestSummary> {
  try {
    return config.transport === 'http'
      ? await probeHttp(config, timeoutMs)
      : await probeStdio(config, timeoutMs)
  } catch (error) {
    const msg = error instanceof Error
      ? (error.name === 'AbortError' || error.message.includes('aborted') ? 'Таймаут подключения (10 сек).' : error.message)
      : String(error)
    return {
      status: 'error',
      testedAt: Date.now(),
      error: msg
    }
  }
}
