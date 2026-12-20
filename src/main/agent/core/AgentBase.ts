import { ToolBase } from './ToolBase'

export interface AgentContext {
  agentId?: string
  isSubagent?: boolean
  role?: string
  roleInstructions?: string
  subagentConstraints?: string[]
  workspacePath?: string
  userRulesPrompt?: string
  userPromptPath?: string
  projectRules?: string
  mcpServersSummary?: string
  availableTools?: ReadonlySet<string>
  readOnlyMode?: boolean
  hasVerificationTools?: boolean
  isTimeSensitiveTurn?: boolean
  [key: string]: unknown
}

/**
 * AgentBase — abstract base class for Zipply agents with an explicit empty-start toolset.
 */
export abstract class AgentBase {
  protected _tools: Map<string, ToolBase> = new Map()

  abstract get id(): string
  abstract get name(): string
  abstract getSystemPrompt(context: AgentContext): string

  get isReadOnly(): boolean {
    return false
  }

  getRoleInstructions?(): { role: string; instructions: string; constraints?: string[] } | null

  addTool(tool: ToolBase): void {
    this._tools.set(tool.name.toLowerCase(), tool)
  }

  removeTool(name: string): void {
    this._tools.delete(name.toLowerCase())
  }

  getTools(): ToolBase[] {
    return Array.from(this._tools.values())
  }

  getHandler(name: string): ToolBase | undefined {
    return this._tools.get(name.toLowerCase())
  }
}
