import type { AgentBase } from '../core/AgentBase'
import { getPluginToolIds } from '../plugins/BuiltInPlugins'
import { PluginManagerTool } from '../plugins/PluginManagerTool'
import { McpToolAdapter } from '../mcp/McpToolAdapter'
import type { McpRuntimeManager, McpToolDescriptor } from '../mcp/McpRuntimeManager'

export interface SkillToolBindingStatus {
  reference: string
  status: string
}

export interface ToolSearchEntry {
  reference: string
  name: string
  description: string
  source: 'core' | 'plugin' | 'mcp'
}

export type ParsedSkillToolReference =
  | { kind: 'core'; toolName: string }
  | { kind: 'plugin'; pluginId: string; toolId: string }
  | { kind: 'mcp'; serverId: string; toolId: string }

export interface SkillToolBindingContext {
  agent: AgentBase
  installedPlugins: readonly string[]
  selectedMcpServers: ReadonlySet<string>
  canActivateMcpTools?: boolean
  mcp?: McpRuntimeManager
  selectMcpServer?: (serverId: string) => void
  loadMcpTool?: (serverId: string, toolId: string) => McpToolDescriptor | undefined
  connectConfiguredMcp?: (query: string, signal?: AbortSignal) => Promise<{ connected: string[]; failed: string[]; notAttempted?: string[] }>
  connectMcpServer?: (serverId: string, signal?: AbortSignal) => Promise<boolean>
}

export function parseSkillToolReference(reference: string): ParsedSkillToolReference | undefined {
  const core = /^core:([a-zA-Z0-9_-]{1,128})$/.exec(reference)
  if (core) return { kind: 'core', toolName: core[1] }
  const plugin = /^plugin:([a-zA-Z0-9_-]{1,64})\/([a-zA-Z0-9_-]{1,128})$/.exec(reference)
  if (plugin) return { kind: 'plugin', pluginId: plugin[1], toolId: plugin[2] }
  const mcp = /^mcp:([a-zA-Z0-9_-]{1,64})\/([a-zA-Z0-9_-]{1,128})$/.exec(reference)
  if (mcp) return { kind: 'mcp', serverId: mcp[1], toolId: mcp[2] }
  return undefined
}

function getConnectedMcpServerIds(mcp?: McpRuntimeManager): Set<string> {
  if (!mcp || typeof mcp.listServers !== 'function') return new Set()
  return new Set(mcp.listServers().filter(server => server.state === 'connected').map(server => server.id))
}

export function bindPluginTool(
  pluginId: string,
  toolId: string,
  context: SkillToolBindingContext,
  readOnly = false
): { ok: true; toolName: string; alreadyLoaded: boolean } | { ok: false; status: string } {
  const manager = context.agent.getHandler('plugin_manager')
  if (!context.installedPlugins.includes(pluginId) || !(manager instanceof PluginManagerTool)) {
    return { ok: false, status: `Для plugin:${pluginId}/${toolId} сначала установите плагин.` }
  }
  const tool = manager.getTool(pluginId, toolId)
  if (readOnly && tool && (tool.getExecutionPolicy().mutates || tool.isAvailableInMode?.(true) === false)) {
    return { ok: false, status: `Инструмент плагина ${tool.name} недоступен в режиме только для чтения.` }
  }
  try {
    const activated = manager.loadTool(pluginId, toolId)
    return { ok: true, toolName: activated.tool.name, alreadyLoaded: activated.alreadyLoaded }
  } catch (error) {
    return { ok: false, status: error instanceof Error ? error.message : String(error) }
  }
}

export async function bindMcpTool(
  serverId: string,
  toolId: string,
  context: SkillToolBindingContext,
  options: { autoConnect?: boolean; signal?: AbortSignal } = {}
): Promise<{ ok: true; descriptor: McpToolDescriptor } | { ok: false; status: string }> {
  const reference = `mcp:${serverId}/${toolId}`
  if (context.canActivateMcpTools === false) {
    return { ok: false, status: 'Инструмент MCP не подключён: текущий режим не разрешает вызовы внешних инструментов.' }
  }
  if (!context.selectedMcpServers.has(serverId)) {
    if (getConnectedMcpServerIds(context.mcp).has(serverId)) {
      context.selectMcpServer?.(serverId)
    } else if (options.autoConnect) {
      try {
        const connected = await context.connectMcpServer?.(serverId, options.signal)
        if (!connected) {
          return { ok: false, status: `MCP-сервер «${serverId}» не настроен как удалённый HTTP-сервер профиля. Сначала настройте его в расширениях.` }
        }
      } catch (error) {
        return { ok: false, status: error instanceof Error ? error.message : `Не удалось подключить MCP-сервер «${serverId}».` }
      }
    } else {
      return { ok: false, status: `Инструмент ${reference} сейчас недоступен.` }
    }
  }
  const descriptor = context.mcp?.listTools().find(tool => tool.serverId === serverId && tool.id === toolId)
  if (!descriptor || !context.mcp) {
    return { ok: false, status: `Инструмент ${reference} сейчас не опубликован выбранным сервером.` }
  }
  if (context.loadMcpTool) {
    if (!context.loadMcpTool(serverId, toolId)) {
      return { ok: false, status: `Инструмент ${reference} сейчас недоступен.` }
    }
  } else if (!context.agent.getHandler(descriptor.id)) {
    context.agent.addTool(new McpToolAdapter(serverId, descriptor, context.mcp))
  }
  return { ok: true, descriptor }
}

export function listDiscoverableTools(
  context: SkillToolBindingContext,
  excludedCoreTools: ReadonlySet<string>
): ToolSearchEntry[] {
  const entries = new Map<string, ToolSearchEntry>()
  const pluginRefs = new Set(context.installedPlugins.flatMap(pluginId =>
    getPluginToolIds(pluginId).map(toolId => `plugin:${pluginId}/${toolId}`)))
  const pluginToolIds = new Set([...pluginRefs].map(reference => reference.slice(reference.indexOf('/') + 1)))

  for (const tool of context.agent.getTools()) {
    if (excludedCoreTools.has(tool.name) || tool.name.startsWith('mcp_') || pluginToolIds.has(tool.name)) continue
    const reference = `core:${tool.name}`
    entries.set(reference, { reference, name: tool.name, description: tool.description, source: 'core' })
  }

  for (const reference of pluginRefs) {
    const description = describeSkillToolReference(reference, context)
    if (!description) continue
    const parsed = parseSkillToolReference(reference)
    if (!parsed || parsed.kind !== 'plugin') continue
    entries.set(reference, { reference, name: parsed.toolId, description, source: 'plugin' })
  }

  if (context.mcp) {
    const connectedMcpServers = getConnectedMcpServerIds(context.mcp)
    for (const descriptor of context.mcp.listTools()) {
      if (!context.selectedMcpServers.has(descriptor.serverId) && !connectedMcpServers.has(descriptor.serverId)) continue
      const reference = `mcp:${descriptor.serverId}/${descriptor.id}`
      entries.set(reference, {
        reference,
        name: descriptor.remoteName,
        description: descriptor.description,
        source: 'mcp'
      })
    }
  }
  return [...entries.values()]
}

export async function activateSkillToolBindings(
  references: readonly string[],
  context: SkillToolBindingContext,
  signal?: AbortSignal
): Promise<SkillToolBindingStatus[]> {
  const statuses: SkillToolBindingStatus[] = []
  for (const reference of references) {
    const parsed = parseSkillToolReference(reference)
    if (!parsed) {
      statuses.push({ reference, status: 'Ссылка на инструмент не распознана и пропущена.' })
      continue
    }
    if (parsed.kind === 'core') {
      const tool = context.agent.getHandler(parsed.toolName)
      statuses.push({
        reference,
        status: tool ? `Встроенный инструмент ${tool.name} доступен в этом запуске.` : `Встроенный инструмент ${parsed.toolName} недоступен для выбранного агента.`
      })
      continue
    }
    if (parsed.kind === 'plugin') {
      const result = bindPluginTool(parsed.pluginId, parsed.toolId, context)
      statuses.push({
        reference,
        status: result.ok
          ? (result.alreadyLoaded
              ? `Инструмент ${result.toolName} уже подключён.`
              : `Инструмент ${result.toolName} подключён и доступен со следующего шага.`)
          : result.status
      })
      continue
    }
    const result = await bindMcpTool(parsed.serverId, parsed.toolId, context, { autoConnect: true, signal })
    statuses.push({
      reference,
      status: result.ok
        ? `Инструмент ${result.descriptor.remoteName} доступен через выбранный MCP-сервер.`
        : result.status
    })
  }
  return statuses
}

export function describeSkillToolReference(reference: string, context: SkillToolBindingContext): string | undefined {
  const parsed = parseSkillToolReference(reference)
  if (!parsed) return undefined

  if (parsed.kind === 'core') {
    const tool = context.agent.getHandler(parsed.toolName)
    return tool ? `${tool.name}: ${tool.description}` : undefined
  }

  if (parsed.kind === 'plugin' && context.installedPlugins.includes(parsed.pluginId)) {
    const manager = context.agent.getHandler('plugin_manager')
    if (manager instanceof PluginManagerTool) {
      try {
        return manager.describeTool(parsed.pluginId, parsed.toolId)
      } catch {
        return undefined
      }
    }
    return undefined
  }

  if (parsed.kind === 'mcp' && (context.selectedMcpServers.has(parsed.serverId) || getConnectedMcpServerIds(context.mcp).has(parsed.serverId))) {
    const descriptor = context.mcp?.listTools().find(tool => tool.serverId === parsed.serverId && tool.id === parsed.toolId)
    return descriptor ? `${descriptor.remoteName}: ${descriptor.description}` : undefined
  }

  return undefined
}
