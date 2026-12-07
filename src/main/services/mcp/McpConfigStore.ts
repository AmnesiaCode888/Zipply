import * as fs from 'fs'
import * as path from 'path'
import {
  deriveMcpServerName,
  isLikelySecretKey,
  normalizeMcpTrustPolicy,
  parseMcpServersJson,
  splitCommandLineArgs,
  validateMcpHttpUrl,
  type McpKeyValueInput,
  type McpKeyValuePublic,
  type McpLastTestSummary,
  type McpServerPublicView,
  type McpServerUpsertInput,
  type McpStateSnapshot,
  type McpTransport,
  type McpTrustPolicy
} from '../../../shared/mcp'

export interface McpSecretStoreLike {
  get(key: string): string
  set(key: string, value: string): void
}

interface PersistedKvEntry {
  key: string
  isSecret: boolean
  value?: string
}

interface PersistedMcpServer {
  id: string
  name: string
  enabled: boolean
  transport: McpTransport
  trustPolicy: McpTrustPolicy
  url?: string
  headers: PersistedKvEntry[]
  command?: string
  args: string[]
  cwd?: string
  env: PersistedKvEntry[]
  lastTest?: McpLastTestSummary
  createdAt: number
  updatedAt: number
}

interface PersistedMcpFile {
  version: 1
  servers: PersistedMcpServer[]
}

export interface McpServerResolvedConfig {
  id: string
  name: string
  enabled: boolean
  transport: McpTransport
  trustPolicy: McpTrustPolicy
  url?: string
  headers: Record<string, string>
  command?: string
  args: string[]
  cwd?: string
  env: Record<string, string>
  createdAt: number
  updatedAt: number
}

function makeSecretKey(serverId: string, kind: 'hdr' | 'env', key: string): string {
  const norm = kind === 'hdr' ? key.trim().toLowerCase() : key.trim()
  return `mcp:${serverId}:${kind}:${norm}`
}

function normalizeEntryCompareKey(kind: 'hdr' | 'env', key: string): string {
  if (kind === 'hdr') return key.trim().toLowerCase()
  return process.platform === 'win32' ? key.trim().toLowerCase() : key.trim()
}

function makeSlugId(rawName: string, existingIds: Set<string>): string {
  const base = rawName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'mcp-server'
  if (!existingIds.has(base)) return base
  let suffix = 2
  while (existingIds.has(`${base}-${suffix}`)) suffix++
  return `${base}-${suffix}`
}

/** Persists MCP server configurations in userData while keeping secrets encrypted in SecretStore. */
export class McpConfigStore {
  private readonly filePath: string

  constructor(
    private readonly userDataDir: string,
    private readonly secrets: McpSecretStoreLike
  ) {
    this.filePath = path.join(userDataDir, 'mcp-servers.json')
  }

  getFilePath(): string {
    return this.filePath
  }

  private safeGetSecret(key: string): string {
    try {
      return this.secrets.get(key)
    } catch {
      return ''
    }
  }

  private safeSetSecret(key: string, value: string): void {
    this.secrets.set(key, value)
  }

  private readFileData(): PersistedMcpFile {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedMcpFile>
      if (!parsed || !Array.isArray(parsed.servers)) {
        return { version: 1, servers: [] }
      }
      return {
        version: 1,
        servers: parsed.servers.filter((item): item is PersistedMcpServer =>
          Boolean(item && typeof item.id === 'string' && typeof item.name === 'string')
        )
      }
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { version: 1, servers: [] }
      return { version: 1, servers: [] }
    }
  }

  private writeFileData(data: PersistedMcpFile): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const tempPath = `${this.filePath}.${process.pid}.tmp`
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tempPath, this.filePath)
  }

  private toPublicKv(serverId: string, kind: 'hdr' | 'env', entries: PersistedKvEntry[]): McpKeyValuePublic[] {
    return entries.map((entry) => {
      if (entry.isSecret) {
        const hasValue = Boolean(this.safeGetSecret(makeSecretKey(serverId, kind, entry.key)))
        return { key: entry.key, isSecret: true, hasValue }
      }
      const val = typeof entry.value === 'string' ? entry.value : ''
      return { key: entry.key, value: val, isSecret: false, hasValue: val.length > 0 }
    })
  }

  private toPublicView(server: PersistedMcpServer): McpServerPublicView {
    return {
      id: server.id,
      name: server.name,
      enabled: server.enabled,
      transport: server.transport,
      trustPolicy: normalizeMcpTrustPolicy(server.trustPolicy),
      ...(server.url ? { url: server.url } : {}),
      headers: this.toPublicKv(server.id, 'hdr', server.headers || []),
      ...(server.command ? { command: server.command } : {}),
      args: Array.isArray(server.args) ? server.args : [],
      ...(server.cwd ? { cwd: server.cwd } : {}),
      env: this.toPublicKv(server.id, 'env', server.env || []),
      ...(server.lastTest ? { lastTest: server.lastTest } : {}),
      createdAt: server.createdAt,
      updatedAt: server.updatedAt
    }
  }

  private mergeKvEntries(
    serverId: string,
    kind: 'hdr' | 'env',
    incoming: McpKeyValueInput[] | undefined,
    previous: PersistedKvEntry[]
  ): PersistedKvEntry[] {
    const prevSecretKeys = new Map<string, string>()
    for (const prev of previous) {
      if (prev.isSecret) {
        prevSecretKeys.set(normalizeEntryCompareKey(kind, prev.key), makeSecretKey(serverId, kind, prev.key))
      }
    }

    const dedup = new Map<string, { item: McpKeyValueInput; key: string }>()
    for (const rawItem of incoming ?? []) {
      const cleanKey = typeof rawItem.key === 'string' ? rawItem.key.trim() : ''
      if (!cleanKey || /[\0\r\n]/.test(cleanKey)) continue
      dedup.set(normalizeEntryCompareKey(kind, cleanKey), { item: rawItem, key: cleanKey })
    }

    const nextEntries: PersistedKvEntry[] = []
    const retainedSecretKeys = new Set<string>()

    for (const { item, key } of dedup.values()) {
      const isSecret = typeof item.isSecret === 'boolean' ? item.isSecret : isLikelySecretKey(key)
      if (isSecret) {
        const secretKey = makeSecretKey(serverId, kind, key)
        retainedSecretKeys.add(secretKey)
        if (item.clearSecret) {
          this.safeSetSecret(secretKey, '')
        } else if (typeof item.value === 'string' && item.value.length > 0) {
          if (/[\0\r\n]/.test(item.value)) {
            throw new Error(`Недопустимое управляющее значение в поле "${key}".`)
          }
          this.safeSetSecret(secretKey, item.value)
        }
        nextEntries.push({ key, isSecret: true })
      } else {
        const val = typeof item.value === 'string' ? item.value : ''
        if (/[\0\r\n]/.test(val)) {
          throw new Error(`Недопустимые переносы строк в поле "${key}".`)
        }
        nextEntries.push({ key, value: val, isSecret: false })
      }
    }

    for (const secretKey of prevSecretKeys.values()) {
      if (!retainedSecretKeys.has(secretKey)) {
        this.safeSetSecret(secretKey, '')
      }
    }

    return nextEntries
  }

  private normalizeAndValidateEndpoint(input: McpServerUpsertInput): {
    transport: McpTransport
    url?: string
    command?: string
    args: string[]
    cwd?: string
  } {
    if (input.transport === 'http') {
      const check = validateMcpHttpUrl(typeof input.url === 'string' ? input.url : '')
      if (!check.ok) throw new Error(check.error)
      return { transport: 'http', url: check.url, args: [] }
    }

    const rawCmd = typeof input.command === 'string' ? input.command.trim() : ''
    let command = rawCmd
    let args = Array.isArray(input.args) ? input.args.map(item => String(item)) : []
    if (command && args.length === 0 && /\s/.test(command)) {
      const split = splitCommandLineArgs(command)
      command = split.command
      args = split.args
    }
    if (!command || /[\0\r\n]/.test(command)) {
      throw new Error('Укажите команду для запуска локального MCP-сервера.')
    }
    for (const arg of args) {
      if (/[\0\r\n]/.test(arg)) {
        throw new Error('Аргументы команды не должны содержать переносы строк.')
      }
    }
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined
    if (cwd && /[\0\r\n]/.test(cwd)) {
      throw new Error('Некорректный путь рабочей папки.')
    }
    return { transport: 'stdio', command, args, ...(cwd ? { cwd } : {}) }
  }

  listPublic(): McpStateSnapshot {
    const data = this.readFileData()
    return {
      servers: data.servers.map(srv => this.toPublicView(srv)),
      storagePath: this.filePath
    }
  }

  getPublic(id: string): McpServerPublicView | null {
    const data = this.readFileData()
    const match = data.servers.find(srv => srv.id === id)
    return match ? this.toPublicView(match) : null
  }

  getResolved(id: string): McpServerResolvedConfig | null {
    const data = this.readFileData()
    const match = data.servers.find(srv => srv.id === id)
    if (!match) return null

    const headers: Record<string, string> = {}
    for (const entry of match.headers || []) {
      const val = entry.isSecret ? this.safeGetSecret(makeSecretKey(match.id, 'hdr', entry.key)) : (entry.value ?? '')
      if (val) headers[entry.key] = val
    }

    const env: Record<string, string> = {}
    for (const entry of match.env || []) {
      const val = entry.isSecret ? this.safeGetSecret(makeSecretKey(match.id, 'env', entry.key)) : (entry.value ?? '')
      if (val !== '') env[entry.key] = val
    }

    return {
      id: match.id,
      name: match.name,
      enabled: match.enabled,
      transport: match.transport,
      trustPolicy: normalizeMcpTrustPolicy(match.trustPolicy),
      ...(match.url ? { url: match.url } : {}),
      headers,
      ...(match.command ? { command: match.command } : {}),
      args: Array.isArray(match.args) ? match.args : [],
      ...(match.cwd ? { cwd: match.cwd } : {}),
      env,
      createdAt: match.createdAt,
      updatedAt: match.updatedAt
    }
  }

  upsertServer(input: McpServerUpsertInput): McpServerPublicView {
    const data = this.readFileData()
    const existingIdx = input.id ? data.servers.findIndex(srv => srv.id === input.id) : -1
    const existing = existingIdx >= 0 ? data.servers[existingIdx] : undefined
    const endpoint = this.normalizeAndValidateEndpoint(input)
    const existingIds = new Set(data.servers.map(srv => srv.id))
    const id = existing ? existing.id : (input.id?.trim() && !existingIds.has(input.id.trim())
      ? input.id.trim()
      : makeSlugId(deriveMcpServerName({ ...input, ...endpoint }), existingIds))
    const name = deriveMcpServerName({ ...input, ...endpoint })
    const now = Date.now()

    const headers = endpoint.transport === 'http'
      ? this.mergeKvEntries(id, 'hdr', input.headers, existing?.headers || [])
      : this.mergeKvEntries(id, 'hdr', [], existing?.headers || [])
    const env = endpoint.transport === 'stdio'
      ? this.mergeKvEntries(id, 'env', input.env, existing?.env || [])
      : this.mergeKvEntries(id, 'env', [], existing?.env || [])

    const endpointChanged = Boolean(
      existing && (
        existing.transport !== endpoint.transport
        || existing.url !== endpoint.url
        || existing.command !== endpoint.command
        || JSON.stringify(existing.args || []) !== JSON.stringify(endpoint.args)
        || existing.cwd !== endpoint.cwd
      )
    )

    const nextServer: PersistedMcpServer = {
      id,
      name,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : (existing?.enabled ?? true),
      transport: endpoint.transport,
      trustPolicy: input.trustPolicy ? normalizeMcpTrustPolicy(input.trustPolicy) : (existing?.trustPolicy ?? 'ask'),
      ...(endpoint.url ? { url: endpoint.url } : {}),
      headers,
      ...(endpoint.command ? { command: endpoint.command } : {}),
      args: endpoint.args,
      ...(endpoint.cwd ? { cwd: endpoint.cwd } : {}),
      env,
      ...(!endpointChanged && existing?.lastTest ? { lastTest: existing.lastTest } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    }

    if (existingIdx >= 0) {
      data.servers[existingIdx] = nextServer
    } else {
      data.servers.push(nextServer)
    }
    this.writeFileData(data)
    return this.toPublicView(nextServer)
  }

  setEnabled(id: string, enabled: boolean): McpServerPublicView {
    const data = this.readFileData()
    const target = data.servers.find(srv => srv.id === id)
    if (!target) throw new Error('MCP-сервер не найден.')
    target.enabled = Boolean(enabled)
    target.updatedAt = Date.now()
    this.writeFileData(data)
    return this.toPublicView(target)
  }

  deleteServer(id: string): boolean {
    const data = this.readFileData()
    const idx = data.servers.findIndex(srv => srv.id === id)
    if (idx < 0) return false
    const [removed] = data.servers.splice(idx, 1)
    for (const hdr of removed.headers || []) {
      if (hdr.isSecret) this.safeSetSecret(makeSecretKey(removed.id, 'hdr', hdr.key), '')
    }
    for (const envItem of removed.env || []) {
      if (envItem.isSecret) this.safeSetSecret(makeSecretKey(removed.id, 'env', envItem.key), '')
    }
    this.writeFileData(data)
    return true
  }

  recordTestResult(id: string, result: McpLastTestSummary): McpServerPublicView {
    const data = this.readFileData()
    const target = data.servers.find(srv => srv.id === id)
    if (!target) throw new Error('MCP-сервер не найден.')
    target.lastTest = result
    target.updatedAt = Date.now()
    this.writeFileData(data)
    return this.toPublicView(target)
  }

  importJson(rawJson: string): { snapshot: McpStateSnapshot; importedIds: string[]; warnings: string[] } {
    const parsed = parseMcpServersJson(rawJson)
    const existing = this.listPublic().servers
    const idByName = new Map(existing.map(srv => [srv.name.trim().toLowerCase(), srv.id]))
    const importedIds: string[] = []

    for (const entry of parsed.servers) {
      const matchedId = entry.name ? idByName.get(entry.name.trim().toLowerCase()) : undefined
      const saved = this.upsertServer({
        ...entry,
        ...(matchedId ? { id: matchedId } : {})
      })
      idByName.set(saved.name.trim().toLowerCase(), saved.id)
      importedIds.push(saved.id)
    }

    return {
      snapshot: this.listPublic(),
      importedIds,
      warnings: parsed.warnings
    }
  }
}
