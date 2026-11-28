import type { AgentBase } from './AgentBase'
import { parseCodexPatch } from '../tools/ApplyPatchTool'
import {
  DIR_OR_PATH_TOOLS,
  FILE_PATH_TOOLS,
  SHELL_START_TOOLS,
  extractPrimaryTargetPath,
  parseToolArgumentsObject
} from './ToolClassification'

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
  const args = parseToolArgumentsObject(rawArgumentsJson || '{}')
  if (!args) return []

  const handler = agent?.getHandler(toolName)
  const mutatesByPolicy = handler ? handler.getExecutionPolicy(args).mutates : false

  if (toolName === 'apply_patch') {
    if (typeof args.patch === 'string' && args.patch.trim()) {
      try {
        return parseCodexPatch(args.patch)
          .filter((op) => typeof op.path === 'string' && op.path.trim().length > 0)
          .map((op) => ({ path: op.path, isFile: true, isMutation: true }))
      } catch {
        return []
      }
    }
    if (Array.isArray(args.operations)) {
      const targets: ExtractedToolTarget[] = []
      for (const op of args.operations as Array<{ path?: unknown }>) {
        if (typeof op?.path === 'string' && op.path.trim()) {
          targets.push({ path: op.path, isFile: true, isMutation: true })
        }
      }
      return targets
    }
    return []
  }

  if (toolName === 'read_files') {
    if (!Array.isArray(args.files)) return []
    const targets: ExtractedToolTarget[] = []
    for (const item of args.files as Array<{ path?: unknown }>) {
      if (typeof item?.path === 'string' && item.path.trim()) {
        targets.push({ path: item.path, isFile: true, isMutation: false })
      }
    }
    return targets
  }

  if (FILE_PATH_TOOLS.has(toolName)) {
    const p = extractPrimaryTargetPath(args)
    if (p) {
      const isMutation = toolName === 'write_file' || toolName === 'edit_file' ? true : mutatesByPolicy
      return [{ path: p, isFile: true, isMutation }]
    }
    return []
  }

  if (DIR_OR_PATH_TOOLS.has(toolName)) {
    const p = args.path
    if (typeof p === 'string' && p.trim()) {
      return [{ path: p, isFile: false, isMutation: false }]
    }
    return []
  }

  if (SHELL_START_TOOLS.has(toolName)) {
    const cwd = args.cwd || args.workdir
    if (typeof cwd === 'string' && cwd.trim()) {
      return [{ path: cwd, isFile: false, isMutation: mutatesByPolicy }]
    }
    return []
  }

  return []
}
