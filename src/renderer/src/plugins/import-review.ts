import {
  deriveMcpServerName, parseMcpServersJson, isLikelySecretKey,
  type McpKeyValueInput, type McpServerPublicView, type McpServerUpsertInput
} from '../../../shared/mcp'

type Endpoint = Pick<McpServerUpsertInput, 'transport' | 'url' | 'command' | 'args'>
const normalizedName = (name: string): string => name.trim().normalize('NFKC').toLowerCase()

export function conflict(server: McpServerUpsertInput, existing: readonly McpServerPublicView[]): boolean {
  const name = normalizedName(deriveMcpServerName(server))
  return existing.some(item => item.id !== server.id && normalizedName(item.name) === name)
}

// Quote for splitCommandLineArgs, which preserves backslashes in single quotes.
// A single apostrophe in a path is its own double-quoted piece of the token.
export function editableCommand(server: Endpoint): string {
  return [server.command || '', ...server.args ?? []].map(part =>
    !part.length || /[\s"']/.test(part) ? "'" + part.replaceAll("'", "'\"'\"'") + "'" : part
  ).join(' ')
}

/** Preview only. Never copy userinfo, query strings, arbitrary flag values,
 * headers or environment values onto cards, prompts or status messages. */
export function endpointLabel(server: Endpoint): string {
  if (server.transport === 'http') {
    try {
      const url = new URL(server.url ?? '')
      const path = url.pathname.split('/').map(segment =>
        segment.length > 32 || /^(?:sk[-_]|token=|key=)/i.test(segment) ? '…' : segment).join('/')
      return url.origin + path + (url.search || url.hash ? '?…' : '')
    } catch { return 'Адрес недоступен' }
  }
  const launcher = server.command ?? ''
  const args: string[] = []
  let redact = false
  let packageExpected = /(?:^|[/\\])(?:npx|npm|pnpm|uvx|yarn)(?:\.cmd|\.exe)?$/i.test(launcher)
  for (const arg of server.args ?? []) {
    if (redact) { args.push('•••'); redact = false; continue }
    if (/^--?[\w-]+(?:=|$)/.test(arg)) {
      const [flag] = arg.split('=')
      redact = !arg.includes('=') && (isLikelySecretKey(flag) || /token|secret|pass|key|auth|header|credential/i.test(flag))
      args.push(flag + (arg.includes('=') ? '=•••' : ''))
    } else if (packageExpected && /^(?:@[\w-]+\/)?[\w.-]+(?:@[\w.-]+)?$/.test(arg)) {
      args.push(arg)
      packageExpected = ['exec', 'dlx', 'run'].includes(arg)
    } else args.push('…')
  }
  return [launcher, ...args].join(' ')
}

export interface ImportReview {
  json: string
  entries: { name: string; endpoint: string }[]
  skipped: number
  privateFields: number
}

function record(items?: McpKeyValueInput[]): Record<string, string> {
  return Object.fromEntries((items ?? []).map(item => [item.key, item.value ?? '']))
}

/** Use the same parser as the importer, then submit only the reviewed
 * configuration. Imported settings never grant trust or enable execution. */
export function reviewImport(raw: string, existing: readonly McpServerPublicView[]): ImportReview {
  const parsed = parseMcpServersJson(raw)
  const names = new Set(existing.map(item => normalizedName(item.name)))
  const entries: ImportReview['entries'] = []
  let privateFields = 0
  const mcpServers = Object.fromEntries(parsed.servers.map(server => {
    const name = deriveMcpServerName(server)
    const key = normalizedName(name)
    if (names.has(key)) throw new Error('Имя «' + name + '» уже занято. Переименуйте сервер в JSON и повторите импорт.')
    names.add(key)
    const fields = server.transport === 'http' ? server.headers : server.env
    privateFields += fields?.filter(item => item.isSecret && item.value).length ?? 0
    const config = server.transport === 'http'
      ? { url: server.url, headers: record(server.headers) }
      : { command: server.command, args: server.args, cwd: server.cwd, env: record(server.env) }
    entries.push({ name, endpoint: endpointLabel(server) })
    return [name, { ...config, enabled: false, disabled: true, trustPolicy: 'ask' }]
  }))
  return { entries, privateFields, skipped: parsed.warnings.length, json: JSON.stringify({ mcpServers }) }
}
