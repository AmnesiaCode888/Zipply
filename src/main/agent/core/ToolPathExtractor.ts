import type { AgentBase } from './AgentBase'

export interface ExtractedToolTarget {
  path: string
  isFile: boolean
  isMutation: boolean
}

export function extractToolTargetPaths(
  toolName: string,
  rawArgumentsJson: string,
  agent?: Pick<AgentBase, 'getHandler'>
): ExtractedToolTarget[] {
  let args: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(rawArgumentsJson || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    args = parsed as Record<string, unknown>
  } catch {
    return []
  }

  const handler = agent?.getHandler(toolName)
  const policy = handler?.getExecutionPolicy(args)
  const declared = handler?.getTargetPaths?.(args)
  if (declared && declared.length > 0) {
    return declared
      .filter(target => typeof target.path === 'string' && target.path.trim().length > 0)
      .map(target => ({
        path: target.path.trim(),
        isFile: target.isFile ?? true,
        isMutation: target.isMutation ?? Boolean(policy?.mutates)
      }))
  }

  const domain = policy?.domain
  const directPath = args.path || args.filePath || args.file_path || args.filepath || args.filename || args.file
  if (typeof directPath === 'string' && directPath.trim()) {
    return [{
      path: directPath.trim(),
      isFile: domain !== 'shell' && domain !== 'read' ? true : Boolean(args.file || args.filePath || args.file_path || args.filepath || args.filename),
      isMutation: Boolean(policy?.mutates)
    }]
  }

  if (domain === 'shell') {
    const cwd = args.cwd || args.workdir
    if (typeof cwd === 'string' && cwd.trim()) {
      return [{ path: cwd.trim(), isFile: false, isMutation: Boolean(policy?.mutates) }]
    }
  }

  return []
}
