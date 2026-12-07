import {
  deriveMcpServerName,
  isLikelySecretKey,
  normalizeMcpTrustPolicy,
  parseMcpServersJson,
  splitCommandLineArgs,
  validateMcpHttpUrl,
  type McpImportResult,
  type McpServerPublicView,
  type McpServerUpsertInput,
  type McpStateSnapshot
} from '../../../shared/mcp'
import { appStorage } from './appStorage'

export const MCP_CHANGED_EVENT = 'zipply:mcp-changed'
const DEMO_MCP_KEY = 'zipply_mcp_demo_v1'

export function isElectronMcpAvailable(): boolean {
  return Boolean(typeof window !== 'undefined' && window.api?.mcp)
}

function emitMcpChanged(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(MCP_CHANGED_EVENT))
  }
}

function readDemoServers(): McpServerPublicView[] {
  try {
    const raw = appStorage.getItem(DEMO_MCP_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeDemoServers(servers: McpServerPublicView[]): void {
  appStorage.setItem(DEMO_MCP_KEY, JSON.stringify(servers))
}

function normalizeDemoServer(input: McpServerUpsertInput, existing?: McpServerPublicView): McpServerPublicView {
  const now = Date.now()
  let url: string | undefined
  let command: string | undefined
  let args: string[] = []
  if (input.transport === 'http') {
    const check = validateMcpHttpUrl(input.url || '')
    if (!check.ok) throw new Error(check.error)
    url = check.url
  } else {
    const rawCmd = (input.command || '').trim()
    const rawArgs = Array.isArray(input.args) ? input.args : []
    if (rawCmd && rawArgs.length === 0 && /\s/.test(rawCmd)) {
      const split = splitCommandLineArgs(rawCmd)
      command = split.command
      args = split.args
    } else {
      command = rawCmd
      args = rawArgs
    }
    if (!command) throw new Error('Укажите команду запуска MCP-сервера.')
  }

  const name = deriveMcpServerName({ ...input, url, command, args })
  const id = existing?.id || input.id || name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || `mcp-${now}`
  const toMaskedKv = (items: McpServerUpsertInput['headers']) => (items || [])
    .filter(item => item.key.trim().length > 0)
    .map(item => {
      const isSecret = typeof item.isSecret === 'boolean' ? item.isSecret : isLikelySecretKey(item.key)
      return isSecret
        ? { key: item.key.trim(), isSecret: true, hasValue: false }
        : { key: item.key.trim(), value: item.value || '', isSecret: false, hasValue: Boolean(item.value) }
    })

  return {
    id,
    name,
    enabled: input.enabled ?? existing?.enabled ?? true,
    transport: input.transport,
    trustPolicy: normalizeMcpTrustPolicy(input.trustPolicy ?? existing?.trustPolicy),
    ...(url ? { url } : {}),
    headers: input.transport === 'http' ? toMaskedKv(input.headers) : [],
    ...(command ? { command } : {}),
    args,
    ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
    env: input.transport === 'stdio' ? toMaskedKv(input.env) : [],
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }
}

export async function loadMcpSnapshot(): Promise<McpStateSnapshot> {
  if (isElectronMcpAvailable()) {
    return window.api!.mcp!.list()
  }
  return { servers: readDemoServers() }
}

export async function saveMcpServer(input: McpServerUpsertInput): Promise<McpServerPublicView> {
  if (isElectronMcpAvailable()) {
    const saved = await window.api!.mcp!.saveServer(input)
    emitMcpChanged()
    return saved
  }
  const list = readDemoServers()
  const idx = input.id ? list.findIndex(item => item.id === input.id) : -1
  const next = normalizeDemoServer(input, idx >= 0 ? list[idx] : undefined)
  if (idx >= 0) list[idx] = next
  else list.push(next)
  writeDemoServers(list)
  emitMcpChanged()
  return next
}

export async function toggleMcpServer(id: string, enabled: boolean): Promise<McpServerPublicView> {
  if (isElectronMcpAvailable()) {
    const updated = await window.api!.mcp!.toggleServer(id, enabled)
    emitMcpChanged()
    return updated
  }
  const list = readDemoServers()
  const target = list.find(item => item.id === id)
  if (!target) throw new Error('MCP-сервер не найден.')
  target.enabled = Boolean(enabled)
  target.updatedAt = Date.now()
  writeDemoServers(list)
  emitMcpChanged()
  return target
}

export async function deleteMcpServer(id: string): Promise<boolean> {
  if (isElectronMcpAvailable()) {
    const res = await window.api!.mcp!.deleteServer(id)
    emitMcpChanged()
    return res.ok
  }
  const list = readDemoServers()
  const next = list.filter(item => item.id !== id)
  writeDemoServers(next)
  emitMcpChanged()
  return next.length !== list.length
}

export async function importMcpJson(rawJson: string): Promise<McpImportResult> {
  if (isElectronMcpAvailable()) {
    const res = await window.api!.mcp!.importJson(rawJson)
    emitMcpChanged()
    return res
  }
  const parsed = parseMcpServersJson(rawJson)
  const list = readDemoServers()
  const importedIds: string[] = []
  for (const entry of parsed.servers) {
    const idx = list.findIndex(item => item.name.toLowerCase() === (entry.name || '').toLowerCase())
    const next = normalizeDemoServer(entry, idx >= 0 ? list[idx] : undefined)
    if (idx >= 0) list[idx] = next
    else list.push(next)
    importedIds.push(next.id)
  }
  writeDemoServers(list)
  emitMcpChanged()
  return { snapshot: { servers: list }, importedIds, warnings: parsed.warnings }
}

export async function testMcpServer(id: string): Promise<McpServerPublicView> {
  if (isElectronMcpAvailable()) {
    const tested = await window.api!.mcp!.testServer(id)
    emitMcpChanged()
    return tested
  }
  throw new Error('Проверка MCP-сервера доступна в desktop-приложении Zipply.')
}
