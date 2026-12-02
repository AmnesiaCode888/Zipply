import { AgentBase, AgentContext } from '../core/AgentBase'
import { SystemPromptPipeline } from '../core/SystemPromptPipeline'
import { AskUserTool } from '../tools/AskUserTool'
import { DeleteFileTool } from '../tools/DeleteFileTool'
import { EditFileTool } from '../tools/EditFileTool'
import { FindFilesTool } from '../tools/FindFilesTool'
import { GrepFilesTool } from '../tools/GrepFilesTool'
import { ListDirTool } from '../tools/ListDirTool'
import { MoveFileTool } from '../tools/MoveFileTool'
import { ReadFileTool } from '../tools/ReadFileTool'
import { StageMessageTool } from '../tools/StageMessageTool'
import { TavilySearchTool } from '../tools/TavilySearchTool'
import { TerminalTool } from '../tools/TerminalTool'
import { WebFetchTool } from '../tools/WebFetchTool'
import { WriteFileTool } from '../tools/WriteFileTool'

/**
 * ZipplyAgent — Master agent.
 */
export class ZipplyAgent extends AgentBase {
  constructor() {
    super()
    this.addTool(new StageMessageTool())
    this.addTool(new ReadFileTool())
    this.addTool(new WriteFileTool())
    this.addTool(new EditFileTool())
    this.addTool(new ListDirTool())
    this.addTool(new FindFilesTool())
    this.addTool(new GrepFilesTool())
    this.addTool(new DeleteFileTool())
    this.addTool(new MoveFileTool())
    this.addTool(new TerminalTool())
    this.addTool(new TavilySearchTool())
    this.addTool(new WebFetchTool())
    this.addTool(new AskUserTool())
  }

  get id(): string {
    return 'zipply'
  }

  get name(): string {
    return 'Zipply'
  }

  getSystemPrompt(context: AgentContext): string {
    return SystemPromptPipeline.compile(this.id, context).systemPromptPrefix
  }
}
