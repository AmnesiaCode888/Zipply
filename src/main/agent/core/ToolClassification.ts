import * as path from 'path'

export const FILE_PATH_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'verify_file',
  'code_intelligence'
])

export const DIR_OR_PATH_TOOLS = new Set([
  'list_dir',
  'search_project',
  'find_files'
])

export const FILE_TOOLS_ALL = new Set([
  ...FILE_PATH_TOOLS,
  ...DIR_OR_PATH_TOOLS,
  'read_files'
])

export const WORKSPACE_EDIT_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch'
])

export const SHELL_START_TOOLS = new Set([
  'exec_command',
  'terminal',
  'run_command',
  'process_start'
])

export const SHELL_PROGRESS_TOOLS = new Set([
  'exec_command',
  'write_stdin',
  'terminal',
  'run_command',
  'execute_command',
  'bash',
  'sh',
  'process_poll'
])

const TARGET_PATH_KEYS = ['path', 'filePath', 'file_path', 'filepath', 'filename', 'file'] as const

/** Returns true when `target` is equal to or inside `root` without escaping via `..` or another root. */
export function isWithinDirectory(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** Returns true when `target` is strictly inside `parent` (not equal to `parent`). */
export function isStrictlyInsideDirectory(parent: string, target: string): boolean {
  const relative = path.relative(parent, target)
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** Neutralizes control characters and angle brackets in untrusted metadata before rendering or prompting. */
export function sanitizeUntrustedText(value: string, maxLength: number): string {
  return value.replace(/[\u0000-\u001f\u007f<>]/g, character =>
    character === '<' ? '‹' : character === '>' ? '›' : ' '
  ).slice(0, maxLength)
}

/** Parses a JSON string only if it represents a non-array plain object; returns null otherwise. */
export function parseToolArgumentsObject(raw: string): Record<string, unknown> | null {
  if (!raw || !raw.trim()) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/** Extracts the primary file/path target argument across supported parameter aliases. */
export function extractPrimaryTargetPath(args: Record<string, unknown>, fallback = ''): string {
  for (const key of TARGET_PATH_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return fallback
}

/** Assigns synthetic IDs to any tool call items missing an `id`. */
export function ensureToolCallIds(toolCalls?: readonly { id?: string }[]): void {
  if (!toolCalls) return
  for (const toolCall of toolCalls) {
    if (!toolCall.id) {
      toolCall.id = `call_${Math.random().toString(36).slice(2)}`
    }
  }
}
