import type { OpenAiToolDefinition } from '../services/ChatService'
import { ToolBase, type ToolExecutionPolicy, type ToolResult } from '../core/ToolBase'
import { parseToolArgs } from './fs/fsShared'

const OPTIONAL = new Set(['move_file', 'delete_file', 'load_skill', 'code_intel', 'web_search',
  'web_fetch', 'workspace_diff', 'schedule_task', 'code_exec', 'aggregate_matches'])

/** A per-run view over the schemas already allowed by the actual role and access mode. */
export class DiscoverToolsTool extends ToolBase {
  private available = new Map<string, string>()
  private readonly active = new Set<string>()
  revision = 0

  get name() { return 'discover_tools' }
  get description() { return 'Activate optional built-in tools by name for subsequent rounds. Use * to list without activation.' }
  get parameters() {
    return { query: { type: 'string', required: true,
      description: 'Name or keywords. Optional tools: ' + [...this.available.keys()].join(', ') } }
  }
  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'meta', mutates: false, cacheable: false, parallelSafe: false }
  }

  project(defs: OpenAiToolDefinition[]): OpenAiToolDefinition[] {
    this.available = new Map(defs.filter(d => OPTIONAL.has(d.function.name))
      .map(d => [d.function.name, d.function.description ?? '']))
    for (const name of this.active) if (!this.available.has(name)) this.active.delete(name)
    return defs.filter(d => !this.available.has(d.function.name) || this.active.has(d.function.name))
      .map(d => d.function.name === this.name
        ? { ...d, function: { ...d.function, parameters: { ...d.function.parameters, properties: {
            query: { type: 'string', description: this.parameters.query.description }
          } } } }
        : d)
  }

  async execute(json: string): Promise<ToolResult> {
    const query = parseToolArgs(json)?.query
    if (typeof query !== 'string' || !query.trim() || query.length > 200) {
      return { error: true, formattedContent: 'Specify a tool name or *.' }
    }
    const tokens = query.trim().toLowerCase().split(/[\s,]+/)
    const matches = [...this.available].filter(([name, desc]) =>
      query.trim() === '*' || tokens.some(s => s === name || (s.length >= 3 && (name + ' ' + desc).toLowerCase().includes(s))))
    if (query.trim() === '*') return {
      success: true, formattedContent: matches.map(([name, desc]) => name + ' — ' + desc.slice(0, 100)).join('\n') || 'No optional tools.'
    }
    const selected = matches.sort(([a], [b]) => Number(tokens.includes(b)) - Number(tokens.includes(a))).slice(0, 3)
    for (const [name] of selected) {
      if (!this.active.has(name)) { this.active.add(name); this.revision++ }
    }
    return { success: true, formattedContent: selected.length
      ? 'Available next round: ' + selected.map(([name]) => name).join(', ')
      : 'No matching optional tools. Use * to see allowed names.' }
  }
}
