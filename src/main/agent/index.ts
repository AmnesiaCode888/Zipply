/**
 * Clean Zipply agent entry point (V2 empty-toolkit baseline).
 */
import * as fs from 'fs/promises'
import type { AgentEvent } from '../../shared/agentEvents'
import { AgentBase } from './core/AgentBase'
import { agentRegistry } from './core/AgentRegistry'
import { AgentRunner } from './core/AgentRunner'
import { OpenAiMessage } from './core/ContextCompactor'
import type { ToolBase } from './core/ToolBase'
import { ChatConfig } from './services/ChatService'
import { DiscoverToolsTool } from './tools/DiscoverToolsTool'
import { AggregateMatchesTool } from './tools/AggregateMatchesTool'

function createRunAgent(baseAgent: AgentBase, tools: readonly ToolBase[]): AgentBase {
  if (tools.length === 0) return baseAgent
  class RunAgent extends AgentBase {
    get id(): string { return baseAgent.id }
    get name(): string { return baseAgent.name }
    get isReadOnly(): boolean { return baseAgent.isReadOnly }
    getRoleInstructions() { return baseAgent.getRoleInstructions?.() ?? null }
    getSystemPrompt(context: import('./core/AgentBase').AgentContext): string {
      return baseAgent.getSystemPrompt(context)
    }
  }
  const runAgent = new RunAgent()
  for (const tool of baseAgent.getTools()) runAgent.addTool(tool)
  for (const tool of tools) runAgent.addTool(tool)
  return runAgent
}

/**
 * Run the selected agent for one turn with explicit run-scoped V2 tools (empty by default).
 */
export async function runAgent(
  agentId: string,
  history: OpenAiMessage[],
  settings: ChatConfig,
  onEvent: (evt: AgentEvent) => void,
  abortSignal?: AbortSignal,
  tools: readonly ToolBase[] = []
): Promise<void> {
  if (settings.workspacePath && !settings.planMode) {
    await fs.mkdir(settings.workspacePath, { recursive: true })
  }
  const baseAgent = agentRegistry.getAgent(agentId || 'zipply')
  const enabled = [...tools]
  if (settings.harnessExperiments?.deferredTools) enabled.push(new DiscoverToolsTool())
  if (settings.harnessExperiments?.batch === 'aggregate') enabled.push(new AggregateMatchesTool())
  const agent = createRunAgent(baseAgent, enabled)
  await AgentRunner.run(agent, history, settings, onEvent, abortSignal)
}

export const runZipply = runAgent

export * from './core/AgentBase'
export { harnessExperiments } from './core/HarnessExperiments'
export * from './core/AgentRegistry'
export * from './core/AgentRunner'
export * from './core/Blackboard'
export * from './core/ContextCompactor'
export * from './core/ToolBase'
export * from './core/ToolExecutor'
export * from './services/ChatService'
export * from './agents/ZipplyAgent'
