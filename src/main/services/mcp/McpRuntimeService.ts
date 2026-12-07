import { createHash } from 'crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  validateMcpHttpUrl,
  type McpServerPublicView,
  type McpStateSnapshot
} from '../../../shared/mcp'
import type { McpServerResolvedConfig } from './McpConfigStore'
import { collectInheritedEnv, terminatePidTree } from './McpProcessUtils'

const DEFAULT_CONNECT_TIMEOUT_MS = 12_000
const DEFAULT_CALL_TIMEOUT_MS = 45_000
const DEFAULT_IDLE_TTL_MS = 10 * 60_000
const MAX_TOOL_PAGES = 20
const MAX_STDERR_TAIL = 4096

export interface McpToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpRuntimeToolDescriptor {
  serverId: string
  serverName: string
  name: string
  title?: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: McpToolAnnotations
}

export interface McpCallToolContentItem {
  type: 'text' | 'image' | 'audio' | 'resource' | 'resource_link'
  text?: string
  data?: string
  mimeType?: string
  uri?: string
  name?: string
  description?: string
  resource?: {
    uri?: string
    text?: string
    blob?: string
    mimeType?: string
  }
}

export interface McpCallToolResult {
  content: McpCallToolContentItem[]
  structuredContent?: Record<string, unknown>
  isError: boolean
}

export interface McpConfigReader {
  listPublic(): McpStateSnapshot
  getResolved(id: string): McpServerResolvedConfig | null
}

export interface McpRuntimeOptions {
  connectTimeoutMs?: number
  callTimeoutMs?: number
  idleTtlMs?: number
  clientInfo?: { name: string; version: string }
}

interface PoolEntry {
  serverId: string
  generation: number
  configFingerprint: string
  client: Client | null
  transport: Transport | null
  pid: number | null
  connectPromise: Promise<Client> | null
  toolsPromise: Promise<McpRuntimeToolDescriptor[]> | null
  cachedTools: McpRuntimeToolDescriptor[] | null
  listVersion: number
  lastUsedAt: number
  stderrTail: string
}

function hashResolvedConfig(config: McpServerResolvedConfig): string {
  const canonicalHeaders = Object.keys(config.headers)
    .sort()
    .map((k) => [k, config.headers[k]])
  const canonicalEnv = Object.keys(config.env)
    .sort()
    .map((k) => [k, config.env[k]])
  const payload = JSON.stringify({
    id: config.id,
    transport: config.transport,
    url: config.url || '',
    headers: canonicalHeaders,
    command: config.command || '',
    args: config.args,
    cwd: config.cwd || '',
    env: canonicalEnv
  })
  return createHash('sha256').update(payload).digest('hex')
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = (error as { name?: string }).name
  return name === 'AbortError' || name === 'APIUserAbortError'
}

function isConnectionClosedError(error: unknown): boolean {
  if (!error) return false
  const msg = error instanceof Error ? error.message : String(error)
  return /not connected|connection closed|broken pipe|epipe|econnreset|eof/i.test(msg)
}

function normalizeErrorMessage(error: unknown, stderrTail?: string): string {
  const raw = error instanceof Error ? error.message : String(error)
  const tail = stderrTail?.trim()
  if (tail && !raw.includes(tail)) {
    const lastLines = tail.split(/\r?\n/).slice(-5).join(' | ').slice(-320)
    return `${raw} (stderr: ${lastLines})`
  }
  return raw
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(label)), timeoutMs)
        timer.unref?.()
        if (signal) {
          onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
          signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

function normalizeContentItems(rawResult: Record<string, unknown>): McpCallToolResult {
  const content: McpCallToolContentItem[] = []
  if (Array.isArray(rawResult.content)) {
    for (const entry of rawResult.content) {
      if (!entry || typeof entry !== 'object') continue
      const obj = entry as Record<string, unknown>
      const type = obj.type
      if (type === 'text' && typeof obj.text === 'string') {
        content.push({ type: 'text', text: obj.text })
      } else if (type === 'image' && typeof obj.data === 'string' && typeof obj.mimeType === 'string') {
        content.push({ type: 'image', data: obj.data, mimeType: obj.mimeType })
      } else if (type === 'audio' && typeof obj.data === 'string' && typeof obj.mimeType === 'string') {
        content.push({ type: 'audio', data: obj.data, mimeType: obj.mimeType })
      } else if (type === 'resource' && obj.resource && typeof obj.resource === 'object') {
        const res = obj.resource as Record<string, unknown>
        content.push({
          type: 'resource',
          resource: {
            ...(typeof res.uri === 'string' ? { uri: res.uri } : {}),
            ...(typeof res.text === 'string' ? { text: res.text } : {}),
            ...(typeof res.blob === 'string' ? { blob: res.blob } : {}),
            ...(typeof res.mimeType === 'string' ? { mimeType: res.mimeType } : {})
          }
        })
      } else if (type === 'resource_link' && typeof obj.uri === 'string') {
        content.push({
          type: 'resource_link',
          uri: obj.uri,
          ...(typeof obj.name === 'string' ? { name: obj.name } : {}),
          ...(typeof obj.description === 'string' ? { description: obj.description } : {}),
          ...(typeof obj.mimeType === 'string' ? { mimeType: obj.mimeType } : {})
        })
      }
    }
  } else if ('toolResult' in rawResult && rawResult.toolResult !== undefined) {
    content.push({
      type: 'text',
      text: typeof rawResult.toolResult === 'string'
        ? rawResult.toolResult
        : JSON.stringify(rawResult.toolResult, null, 2)
    })
  }

  const structuredContent = rawResult.structuredContent && typeof rawResult.structuredContent === 'object'
    ? (rawResult.structuredContent as Record<string, unknown>)
    : undefined

  return {
    content,
    ...(structuredContent ? { structuredContent } : {}),
    isError: rawResult.isError === true
  }
}

/** Lazy pooled MCP runtime managing Stdio, Streamable HTTP, and SSE client sessions. */
export class McpRuntimeService {
  private readonly entries = new Map<string, PoolEntry>()
  private readonly connectTimeoutMs: number
  private readonly callTimeoutMs: number
  private readonly idleTtlMs: number
  private readonly clientInfo: { name: string; version: string }
  private sweepTimer: NodeJS.Timeout | null = null
  private disposed = false

  constructor(
    private readonly configReader: McpConfigReader,
    options?: McpRuntimeOptions
  ) {
    this.connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.callTimeoutMs = options?.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    this.idleTtlMs = options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
    this.clientInfo = options?.clientInfo ?? { name: 'zipply', version: '1.0.0' }

    if (this.idleTtlMs > 0) {
      const intervalMs = Math.min(60_000, Math.max(5_000, Math.floor(this.idleTtlMs / 2)))
      this.sweepTimer = setInterval(() => {
        void this.evictIdleEntries()
      }, intervalMs)
      this.sweepTimer.unref?.()
    }
  }

  /** Lists currently enabled server summaries without opening network/process connections. */
  listEnabledServers(): McpServerPublicView[] {
    return this.configReader.listPublic().servers.filter((server) => server.enabled)
  }

  getConnectionState(serverId: string): 'idle' | 'connected' {
    const entry = this.entries.get(serverId)
    return entry?.client ? 'connected' : 'idle'
  }

  getServerVersion(serverId: string): { name?: string; version?: string } | undefined {
    const version = this.entries.get(serverId)?.client?.getServerVersion()
    if (!version) return undefined
    return { name: version.name, version: version.version }
  }

  /** Lazily discovers and caches tools for a single enabled MCP server. */
  async listTools(
    serverId: string,
    opts?: { forceRefresh?: boolean; signal?: AbortSignal }
  ): Promise<McpRuntimeToolDescriptor[]> {
    const config = this.requireEnabledConfig(serverId)
    const entry = await this.prepareEntry(config)
    entry.lastUsedAt = Date.now()

    if (!opts?.forceRefresh && entry.cachedTools) {
      return entry.cachedTools
    }
    if (!opts?.forceRefresh && entry.toolsPromise) {
      return await entry.toolsPromise
    }

    const fetchPromise = this.fetchToolsForEntry(entry, config, opts?.signal)
    entry.toolsPromise = fetchPromise
    try {
      return await fetchPromise
    } finally {
      if (entry.toolsPromise === fetchPromise) {
        entry.toolsPromise = null
      }
    }
  }

  /** Lazily queries tools across all enabled MCP servers with bounded concurrency. */
  async listAllEnabledTools(opts?: {
    concurrency?: number
    forceRefresh?: boolean
    signal?: AbortSignal
  }): Promise<{
    tools: McpRuntimeToolDescriptor[]
    errors: Array<{ serverId: string; serverName: string; error: string }>
  }> {
    const enabled = this.listEnabledServers()
    if (enabled.length === 0) return { tools: [], errors: [] }

    const limit = Math.max(1, Math.min(opts?.concurrency ?? 3, enabled.length))
    const tools: McpRuntimeToolDescriptor[] = []
    const errors: Array<{ serverId: string; serverName: string; error: string }> = []
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (cursor < enabled.length) {
        if (opts?.signal?.aborted) break
        const server = enabled[cursor++]
        try {
          const list = await this.listTools(server.id, {
            forceRefresh: opts?.forceRefresh,
            signal: opts?.signal
          })
          tools.push(...list)
        } catch (error) {
          if (isAbortError(error)) throw error
          errors.push({
            serverId: server.id,
            serverName: server.name,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
    }

    await Promise.all(Array.from({ length: limit }, () => worker()))
    return { tools, errors }
  }

  /** Calls a tool on a pooled MCP server connection (connects lazily if needed). */
  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: { signal?: AbortSignal; timeoutMs?: number; retryOnDisconnect?: boolean }
  ): Promise<McpCallToolResult> {
    const timeoutMs = opts?.timeoutMs ?? this.callTimeoutMs

    const invokeOnce = async (): Promise<McpCallToolResult> => {
      const config = this.requireEnabledConfig(serverId)
      const entry = await this.prepareEntry(config)
      const client = await this.ensureConnected(entry, config, opts?.signal)
      entry.lastUsedAt = Date.now()
      try {
        const raw = await client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { signal: opts?.signal, timeout: timeoutMs }
        )
        entry.lastUsedAt = Date.now()
        return normalizeContentItems(raw as Record<string, unknown>)
      } catch (error) {
        if (isConnectionClosedError(error)) {
          await this.invalidateServer(serverId)
        }
        throw error
      }
    }

    try {
      return await invokeOnce()
    } catch (error) {
      if (opts?.retryOnDisconnect && !opts.signal?.aborted && isConnectionClosedError(error)) {
        await this.invalidateServer(serverId)
        return await invokeOnce()
      }
      if (isAbortError(error)) throw error
      const stderrTail = this.entries.get(serverId)?.stderrTail
      throw new Error(normalizeErrorMessage(error, stderrTail))
    }
  }

  /** Closes and removes any cached client/transport/process for the given server ID. */
  async invalidateServer(serverId: string): Promise<void> {
    const entry = this.entries.get(serverId)
    if (!entry) return
    entry.generation += 1
    this.entries.delete(serverId)
    await this.closeEntryResources(entry)
  }

  /** Closes all active MCP connections and clears cached tool lists. */
  async invalidateAll(): Promise<void> {
    const active = [...this.entries.values()]
    this.entries.clear()
    for (const entry of active) {
      entry.generation += 1
    }
    await Promise.allSettled(active.map((entry) => this.closeEntryResources(entry)))
  }

  /** Permanently shuts down the runtime pool and background idle sweep timer. */
  async disposeAll(): Promise<void> {
    this.disposed = true
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    await this.invalidateAll()
  }

  private requireEnabledConfig(serverId: string): McpServerResolvedConfig {
    if (this.disposed) {
      throw new Error('MCP runtime остановлен.')
    }
    const config = this.configReader.getResolved(serverId)
    if (!config || !config.enabled) {
      void this.invalidateServer(serverId)
      throw new Error(`MCP-сервер "${serverId}" не найден или выключен.`)
    }
    return config
  }

  private async prepareEntry(config: McpServerResolvedConfig): Promise<PoolEntry> {
    const fingerprint = hashResolvedConfig(config)
    const existing = this.entries.get(config.id)
    if (existing && existing.configFingerprint === fingerprint) {
      return existing
    }
    if (existing) {
      await this.invalidateServer(config.id)
    }

    const created: PoolEntry = {
      serverId: config.id,
      generation: 1,
      configFingerprint: fingerprint,
      client: null,
      transport: null,
      pid: null,
      connectPromise: null,
      toolsPromise: null,
      cachedTools: null,
      listVersion: 0,
      lastUsedAt: Date.now(),
      stderrTail: ''
    }
    this.entries.set(config.id, created)
    return created
  }

  private async ensureConnected(
    entry: PoolEntry,
    config: McpServerResolvedConfig,
    signal?: AbortSignal
  ): Promise<Client> {
    if (entry.client) return entry.client
    if (entry.connectPromise) {
      return await withTimeout(
        entry.connectPromise,
        this.connectTimeoutMs,
        `Превышено время подключения к MCP "${config.name}".`,
        signal
      )
    }

    const gen = entry.generation
    const connectPromise = this.openConnection(entry, config, signal)
    entry.connectPromise = connectPromise
    try {
      const client = await connectPromise
      if (this.disposed || entry.generation !== gen || this.entries.get(entry.serverId) !== entry) {
        await this.closeClientPair(client, entry.transport, entry.pid)
        throw new Error(`Соединение с MCP "${config.name}" было отменено.`)
      }
      return client
    } finally {
      if (entry.connectPromise === connectPromise) {
        entry.connectPromise = null
      }
    }
  }

  private async openConnection(
    entry: PoolEntry,
    config: McpServerResolvedConfig,
    signal?: AbortSignal
  ): Promise<Client> {
    if (config.transport === 'stdio') {
      return await this.connectStdio(entry, config, signal)
    }
    return await this.connectHttpWithFallback(entry, config, signal)
  }

  private createSdkClient(entry: PoolEntry, expectedGen: number): Client {
    const client = new Client(this.clientInfo, { capabilities: {} })
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (entry.generation !== expectedGen) return
      entry.cachedTools = null
      entry.listVersion += 1
    })
    return client
  }

  private async connectStdio(
    entry: PoolEntry,
    config: McpServerResolvedConfig,
    signal?: AbortSignal
  ): Promise<Client> {
    if (!config.command) {
      throw new Error(`Для stdio MCP-сервера "${config.name}" не указана команда запуска.`)
    }
    const gen = entry.generation
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      cwd: config.cwd || undefined,
      env: collectInheritedEnv(config.env),
      stderr: 'pipe'
    })

    transport.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (!text) return
      const next = entry.stderrTail + text
      entry.stderrTail = next.length > MAX_STDERR_TAIL ? next.slice(-MAX_STDERR_TAIL) : next
    })

    const handleDrop = (): void => {
      if (entry.generation === gen) {
        entry.client = null
        entry.transport = null
        entry.pid = null
        entry.cachedTools = null
      }
    }
    transport.onclose = handleDrop
    transport.onerror = () => {
      // Transport errors surface cleanly via active request rejection or stderr tail
    }

    const client = this.createSdkClient(entry, gen)
    try {
      await withTimeout(
        client.connect(transport, { signal, timeout: this.connectTimeoutMs }),
        this.connectTimeoutMs + 500,
        `Превышено время запуска stdio MCP "${config.name}".`,
        signal
      )
      entry.client = client
      entry.transport = transport
      entry.pid = transport.pid
      entry.lastUsedAt = Date.now()
      return client
    } catch (error) {
      const pid = transport.pid
      await this.closeClientPair(client, transport, pid)
      if (isAbortError(error)) throw error
      throw new Error(normalizeErrorMessage(error, entry.stderrTail))
    }
  }

  private async connectHttpWithFallback(
    entry: PoolEntry,
    config: McpServerResolvedConfig,
    signal?: AbortSignal
  ): Promise<Client> {
    const validated = validateMcpHttpUrl(config.url || '')
    if (!validated.ok) {
      throw new Error(validated.error)
    }

    const endpoint = new URL(validated.url)
    const requestInit: RequestInit | undefined =
      Object.keys(config.headers).length > 0 ? { headers: config.headers } : undefined
    const gen = entry.generation

    const httpTransport = new StreamableHTTPClientTransport(endpoint, { requestInit })
    const httpClient = this.createSdkClient(entry, gen)
    try {
      await withTimeout(
        httpClient.connect(httpTransport, { signal, timeout: this.connectTimeoutMs }),
        this.connectTimeoutMs + 500,
        `Превышено время HTTP-подключения к MCP "${config.name}".`,
        signal
      )
      httpTransport.onclose = () => {
        if (entry.generation === gen) {
          entry.client = null
          entry.transport = null
          entry.cachedTools = null
        }
      }
      entry.client = httpClient
      entry.transport = httpTransport
      entry.lastUsedAt = Date.now()
      return httpClient
    } catch (streamError) {
      await this.closeClientPair(httpClient, httpTransport, null)
      if (signal?.aborted || isAbortError(streamError)) throw streamError
      if (streamError instanceof StreamableHTTPError && (streamError.code === 401 || streamError.code === 403)) {
        throw new Error(`HTTP ${streamError.code} от MCP "${config.name}": проверьте заголовки авторизации.`)
      }

      // Fall back to legacy SSE transport
      const sseTransport = new SSEClientTransport(endpoint, { requestInit })
      const sseClient = this.createSdkClient(entry, gen)
      try {
        await withTimeout(
          sseClient.connect(sseTransport, { signal, timeout: this.connectTimeoutMs }),
          this.connectTimeoutMs + 500,
          `Превышено время SSE-подключения к MCP "${config.name}".`,
          signal
        )
        sseTransport.onclose = () => {
          if (entry.generation === gen) {
            entry.client = null
            entry.transport = null
            entry.cachedTools = null
          }
        }
        entry.client = sseClient
        entry.transport = sseTransport
        entry.lastUsedAt = Date.now()
        return sseClient
      } catch (sseError) {
        await this.closeClientPair(sseClient, sseTransport, null)
        if (isAbortError(sseError)) throw sseError
        const streamMsg = streamError instanceof Error ? streamError.message : String(streamError)
        const sseMsg = sseError instanceof Error ? sseError.message : String(sseError)
        throw new Error(`Не удалось подключиться к MCP "${config.name}" (HTTP: ${streamMsg}; SSE: ${sseMsg})`)
      }
    }
  }

  private async fetchToolsForEntry(
    entry: PoolEntry,
    config: McpServerResolvedConfig,
    signal?: AbortSignal
  ): Promise<McpRuntimeToolDescriptor[]> {
    const listVersionAtStart = entry.listVersion
    const genAtStart = entry.generation
    const client = await this.ensureConnected(entry, config, signal)

    const items: McpRuntimeToolDescriptor[] = []
    let cursor: string | undefined
    let pages = 0

    do {
      pages += 1
      const page = await client.listTools(
        cursor ? { cursor } : undefined,
        { signal, timeout: this.callTimeoutMs }
      )
      for (const tool of page.tools) {
        const name = typeof tool.name === 'string' ? tool.name.trim() : ''
        if (!name) continue
        items.push({
          serverId: config.id,
          serverName: config.name,
          name,
          ...(typeof tool.title === 'string' && tool.title.trim() ? { title: tool.title.trim() } : {}),
          description: (tool.description || '').trim(),
          inputSchema: (tool.inputSchema && typeof tool.inputSchema === 'object'
            ? tool.inputSchema
            : { type: 'object', properties: {} }) as Record<string, unknown>,
          ...(tool.annotations ? { annotations: tool.annotations } : {})
        })
      }
      cursor = typeof page.nextCursor === 'string' && page.nextCursor.trim() ? page.nextCursor : undefined
    } while (cursor && pages < MAX_TOOL_PAGES)

    entry.lastUsedAt = Date.now()
    if (entry.generation === genAtStart && entry.listVersion === listVersionAtStart) {
      entry.cachedTools = items
    }
    return items
  }

  private async evictIdleEntries(): Promise<void> {
    if (this.disposed || this.idleTtlMs <= 0) return
    const now = Date.now()
    const expiredIds: string[] = []
    for (const [id, entry] of this.entries) {
      if (!entry.connectPromise && !entry.toolsPromise && now - entry.lastUsedAt > this.idleTtlMs) {
        expiredIds.push(id)
      }
    }
    if (expiredIds.length > 0) {
      await Promise.allSettled(expiredIds.map((id) => this.invalidateServer(id)))
    }
  }

  private async closeEntryResources(entry: PoolEntry): Promise<void> {
    const client = entry.client
    const transport = entry.transport
    const pid = entry.pid
    entry.client = null
    entry.transport = null
    entry.pid = null
    entry.cachedTools = null
    await this.closeClientPair(client, transport, pid)
  }

  private async closeClientPair(
    client: Client | null,
    transport: Transport | null,
    pid: number | null
  ): Promise<void> {
    try {
      if (transport instanceof StreamableHTTPClientTransport) {
        await Promise.race([transport.terminateSession().catch(() => {}), sleep(500)])
      }
    } catch {}
    try {
      if (client) {
        await Promise.race([client.close().catch(() => {}), sleep(1_000)])
      } else if (transport) {
        await Promise.race([transport.close().catch(() => {}), sleep(1_000)])
      }
    } catch {}
    if (process.platform === 'win32' && pid) {
      await terminatePidTree(pid)
    }
  }
}
