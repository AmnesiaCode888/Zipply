export type McpTransport = 'http' | 'stdio'

export type McpTrustPolicy = 'ask' | 'read_only_auto' | 'trust'

export type McpProbeStatus = 'idle' | 'checking' | 'connected' | 'error'

export interface McpToolSummary {
  name: string
  description?: string
  readOnlyHint?: boolean
}

export interface McpKeyValuePublic {
  key: string
  value?: string
  isSecret: boolean
  hasValue: boolean
}

export interface McpKeyValueInput {
  key: string
  value?: string
  isSecret?: boolean
  clearSecret?: boolean
}

export interface McpLastTestSummary {
  status: McpProbeStatus
  testedAt?: number
  serverName?: string
  serverVersion?: string
  toolCount?: number
  tools?: McpToolSummary[]
  error?: string
}

export interface McpServerPublicView {
  id: string
  name: string
  enabled: boolean
  transport: McpTransport
  trustPolicy: McpTrustPolicy
  url?: string
  headers: McpKeyValuePublic[]
  command?: string
  args: string[]
  cwd?: string
  env: McpKeyValuePublic[]
  lastTest?: McpLastTestSummary
  createdAt: number
  updatedAt: number
}

export interface McpServerUpsertInput {
  id?: string
  name?: string
  enabled?: boolean
  transport: McpTransport
  trustPolicy?: McpTrustPolicy
  url?: string
  headers?: McpKeyValueInput[]
  command?: string
  args?: string[]
  cwd?: string
  env?: McpKeyValueInput[]
}

export interface McpStateSnapshot {
  servers: McpServerPublicView[]
  storagePath?: string
}

export interface McpImportParseResult {
  servers: McpServerUpsertInput[]
  warnings: string[]
}

export interface McpImportResult {
  snapshot: McpStateSnapshot
  importedIds: string[]
  warnings: string[]
}

export interface McpPresetTemplate {
  id: string
  label: string
  badge: string
  description: string
  defaults: McpServerUpsertInput
  requiresFolderPick?: boolean
  tokenHint?: string
}

const SECRET_KEY_RE = /(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?key|secret|password|passwd|cookie|credential|bearer|database[-_]?url|connection[-_]?string|dsn|(?:^|[-_])(?:key|token|auth|pat|jwt)(?:$|[-_]))/i

const KNOWN_HOST_NAMES: Record<string, string> = {
  'mcp.context7.com': 'Context7',
  'api.githubcopilot.com': 'GitHub Copilot',
  'mcp.linear.app': 'Linear',
  'mcp.notion.com': 'Notion',
  'mcp.figma.com': 'Figma',
  'mcp.sentry.dev': 'Sentry',
  'mcp.stripe.com': 'Stripe'
}

const KNOWN_PACKAGE_NAMES: Record<string, string> = {
  '@modelcontextprotocol/server-filesystem': 'Filesystem',
  '@modelcontextprotocol/server-github': 'GitHub',
  '@modelcontextprotocol/server-postgres': 'PostgreSQL',
  '@modelcontextprotocol/server-sqlite': 'SQLite',
  '@upstash/context7-mcp': 'Context7'
}

export const MCP_PRESETS: readonly McpPresetTemplate[] = [
  {
    id: 'context7',
    label: 'Context7',
    badge: 'URL',
    description: 'Актуальная документация библиотек и фреймворков',
    defaults: {
      name: 'Context7',
      transport: 'http',
      trustPolicy: 'read_only_auto',
      url: 'https://mcp.context7.com/mcp',
      headers: []
    },
    tokenHint: 'Опционально: API-ключ Context7 в заголовке CONTEXT7_API_KEY'
  },
  {
    id: 'github',
    label: 'GitHub',
    badge: 'URL',
    description: 'Репозитории, PR, issues и поиск по коду',
    defaults: {
      name: 'GitHub',
      transport: 'http',
      trustPolicy: 'ask',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: [{ key: 'Authorization', value: '', isSecret: true }]
    },
    tokenHint: 'Вставьте Personal Access Token (формат Bearer ghp_...)'
  },
  {
    id: 'filesystem',
    label: 'Filesystem',
    badge: 'Команда',
    description: 'Локальный доступ к указанной папке через MCP',
    requiresFolderPick: true,
    defaults: {
      name: 'Filesystem',
      transport: 'stdio',
      trustPolicy: 'read_only_auto',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.']
    }
  },
  {
    id: 'postgres',
    label: 'PostgreSQL',
    badge: 'Команда',
    description: 'Схема БД и безопасные запросы к Postgres',
    defaults: {
      name: 'PostgreSQL',
      transport: 'stdio',
      trustPolicy: 'ask',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres'],
      env: [{ key: 'POSTGRES_CONNECTION_STRING', value: '', isSecret: true }]
    },
    tokenHint: 'Укажите строку подключения в переменной POSTGRES_CONNECTION_STRING'
  }
]

/** Returns true when a header or environment variable name likely holds a secret. */
export function isLikelySecretKey(key: string): boolean {
  const normalized = key.trim().toLowerCase().replace(/[\s]+/g, '_')
  if (!normalized) return false
  return SECRET_KEY_RE.test(normalized)
}

/** Splits a shell-style command line into executable command + argument array without running a shell. */
export function splitCommandLineArgs(rawLine: string): { command: string; args: string[] } {
  if (/[\0\r\n]/.test(rawLine)) {
    throw new Error('Команда не должна содержать переносы строк или управляющие символы.')
  }
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let hasToken = false

  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]
    if (quote) {
      if (quote === '"' && ch === '\\' && rawLine[i + 1] === '"') {
        current += '"'
        i++
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }

  if (quote) {
    throw new Error('Незакрытая кавычка в строке команды.')
  }
  if (hasToken) {
    tokens.push(current)
  }

  const [command = '', ...args] = tokens
  return { command, args }
}

export type McpUrlValidationResult =
  | { ok: true; url: string; isInsecureRemote: boolean }
  | { ok: false; error: string }

/** Validates an MCP HTTP/HTTPS endpoint URL and flags non-local plain HTTP endpoints. */
export function validateMcpHttpUrl(rawUrl: string): McpUrlValidationResult {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { ok: false, error: 'Укажите URL MCP-сервера.' }
  }
  if (/[\0\r\n\s]/.test(trimmed)) {
    return { ok: false, error: 'URL не должен содержать пробелы или переносы строк.' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Некорректный формат URL.' }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Поддерживаются только протоколы https:// и http://.' }
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'URL должен содержать имя хоста.' }
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0'
  return {
    ok: true,
    url: parsed.toString(),
    isInsecureRemote: parsed.protocol === 'http:' && !isLocal
  }
}

function titleCaseToken(token: string): string {
  const clean = token.trim()
  if (!clean) return ''
  if (clean.length <= 3 && clean === clean.toUpperCase()) return clean
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}

/** Derives a human-friendly display name when the user leaves the name blank. */
export function deriveMcpServerName(input: Partial<McpServerUpsertInput>): string {
  const explicit = typeof input.name === 'string' ? input.name.trim() : ''
  if (explicit) return explicit

  if (input.transport === 'http' && typeof input.url === 'string' && input.url.trim()) {
    try {
      const host = new URL(input.url.trim()).hostname.toLowerCase()
      if (KNOWN_HOST_NAMES[host]) return KNOWN_HOST_NAMES[host]
      const cleaned = host
        .replace(/^(?:mcp|api|www)\./, '')
        .replace(/\.(?:com|io|dev|app|ai|org|net|local)$/, '')
        .split(/[.-]+/)
        .filter(Boolean)
      if (cleaned.length > 0) {
        return cleaned.map(titleCaseToken).join(' ')
      }
    } catch {
      // Fallback below
    }
  }

  if (input.transport === 'stdio') {
    const args = Array.isArray(input.args) ? input.args : []
    for (const arg of args) {
      const trimmed = arg.trim()
      if (!trimmed || trimmed.startsWith('-')) continue
      const withoutVersion = trimmed.replace(/@(?:\^|~)?[\d.*]+.*$/, (match, offset) => (offset > 0 ? '' : match))
      if (KNOWN_PACKAGE_NAMES[withoutVersion]) return KNOWN_PACKAGE_NAMES[withoutVersion]
      if (trimmed.includes('server-')) {
        const tail = trimmed.split('server-').pop()?.replace(/[^\w-]+.*/, '')
        if (tail) return titleCaseToken(tail)
      }
      if (trimmed.startsWith('@') || trimmed.includes('/mcp') || trimmed.includes('mcp-server')) {
        const seg = trimmed.split('/').pop()?.replace(/^mcp-server-/, '').replace(/-mcp$/, '')
        if (seg) return seg.split(/[-_]+/).map(titleCaseToken).join(' ')
      }
    }
    const cmd = typeof input.command === 'string' ? input.command.trim() : ''
    if (cmd) {
      const base = cmd.split(/[/\\]/).pop()?.replace(/\.(?:exe|cmd|bat|sh)$/i, '') ?? cmd
      return titleCaseToken(base)
    }
  }

  return 'MCP-сервер'
}

export function normalizeMcpTrustPolicy(raw: unknown): McpTrustPolicy {
  if (raw === 'read_only_auto' || raw === 'trust') return raw
  return 'ask'
}

function normalizeKvRecord(raw: unknown): McpKeyValueInput[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const items: McpKeyValueInput[] = []
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim()
    if (!key) continue
    const value = v === undefined || v === null ? '' : String(v)
    items.push({ key, value, isSecret: isLikelySecretKey(key) })
  }
  return items
}

function parseSingleServerObject(raw: unknown, fallbackName?: string): McpServerUpsertInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const explicitName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : fallbackName

  const rawUrl = [obj.url, obj.httpUrl, obj.serverUrl].find(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0
  )
  const rawType = typeof obj.type === 'string' ? obj.type.toLowerCase().trim() : ''
  const rawCommand = typeof obj.command === 'string' ? obj.command.trim() : ''

  if (rawUrl && (!rawCommand || rawType === 'http' || rawType === 'sse' || rawType === 'streamable-http' || !rawType)) {
    const validation = validateMcpHttpUrl(rawUrl)
    if (!validation.ok) {
      throw new Error(`${explicitName ? `"${explicitName}": ` : ''}${validation.error}`)
    }
    const headers = normalizeKvRecord(obj.headers)
    const draft: McpServerUpsertInput = {
      name: explicitName,
      enabled: typeof obj.disabled === 'boolean' ? !obj.disabled : typeof obj.enabled === 'boolean' ? obj.enabled : true,
      transport: 'http',
      trustPolicy: normalizeMcpTrustPolicy(obj.trustPolicy),
      url: validation.url,
      headers
    }
    return { ...draft, name: deriveMcpServerName(draft) }
  }

  if (rawCommand) {
    let command = rawCommand
    let args = Array.isArray(obj.args) ? obj.args.map(item => String(item)) : []
    if (args.length === 0 && /\s/.test(command)) {
      const split = splitCommandLineArgs(command)
      command = split.command
      args = split.args
    }
    if (!command || /[\0\r\n]/.test(command)) {
      throw new Error(`${explicitName ? `"${explicitName}": ` : ''}Некорректная команда запуска.`)
    }
    const cwd = typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : undefined
    const env = normalizeKvRecord(obj.env)
    const draft: McpServerUpsertInput = {
      name: explicitName,
      enabled: typeof obj.disabled === 'boolean' ? !obj.disabled : typeof obj.enabled === 'boolean' ? obj.enabled : true,
      transport: 'stdio',
      trustPolicy: normalizeMcpTrustPolicy(obj.trustPolicy),
      command,
      args,
      ...(cwd ? { cwd } : {}),
      env
    }
    return { ...draft, name: deriveMcpServerName(draft) }
  }

  return null
}

function isServerConfigShape(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return typeof obj.url === 'string'
    || typeof obj.httpUrl === 'string'
    || typeof obj.serverUrl === 'string'
    || typeof obj.command === 'string'
}

/**
 * Parses standard MCP JSON formats:
 * - Claude Desktop / Cursor / Windsurf: `{ "mcpServers": { "name": { ... } } }`
 * - VS Code: `{ "servers": { "name": { ... } } }`
 * - Direct server map `{ "name": { ... } }`, single server object, or array of server objects.
 */
export function parseMcpServersJson(rawJson: string): McpImportParseResult {
  const trimmed = rawJson.trim()
  if (!trimmed) {
    throw new Error('Вставьте JSON с конфигурацией MCP-серверов.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error('Некорректный JSON. Проверьте запятые и кавычки.')
  }

  const servers: McpServerUpsertInput[] = []
  const warnings: string[] = []

  const pushNamedMap = (mapObj: Record<string, unknown>): void => {
    for (const [key, entry] of Object.entries(mapObj)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        warnings.push(`Пропущена некорректная запись "${key}".`)
        continue
      }
      const parsedEntry = parseSingleServerObject(entry, key)
      if (!parsedEntry) {
        warnings.push(`Сервер "${key}" не содержит url или command и был пропущен.`)
        continue
      }
      servers.push(parsedEntry)
    }
  }

  if (Array.isArray(parsed)) {
    for (let i = 0; i < parsed.length; i++) {
      const parsedEntry = parseSingleServerObject(parsed[i])
      if (!parsedEntry) {
        warnings.push(`Элемент #${i + 1} не содержит url или command и был пропущен.`)
        continue
      }
      servers.push(parsedEntry)
    }
  } else if (parsed && typeof parsed === 'object') {
    const root = parsed as Record<string, unknown>
    if (root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)) {
      pushNamedMap(root.mcpServers as Record<string, unknown>)
    } else if (root.servers && typeof root.servers === 'object' && !Array.isArray(root.servers)) {
      pushNamedMap(root.servers as Record<string, unknown>)
    } else if (isServerConfigShape(root)) {
      const single = parseSingleServerObject(root)
      if (single) servers.push(single)
    } else {
      pushNamedMap(root)
    }
  }

  if (servers.length === 0) {
    throw new Error('В JSON не найдено ни одного MCP-сервера (ожидается mcpServers, servers, url или command).')
  }

  return { servers, warnings }
}
