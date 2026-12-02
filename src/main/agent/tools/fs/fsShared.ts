import * as fs from 'fs/promises'
import * as path from 'path'
import type { Blackboard } from '../../core/Blackboard'
import {
  assertFileNotStale,
  inspectWorkspacePath,
  recordReadFileState,
  resolveWorkspacePath,
  walkProject
} from '../../../services/pathUtils'
import { diagnoseWorkspaceFile } from '../../../services/WorkspaceFiles'
import type { WorkspaceDiagnostic } from '../../../../shared/workspaceFiles'

export interface ResolvedFileTarget {
  absPath: string
  actualPath: string
  relPath: string
  displayPath: string
  workspaceRoot: string
  external: boolean
}

export interface DecodedTextContent {
  text: string
  eol: '\r\n' | '\n'
  bom: boolean
}

export interface PostEditDiagnosticsResult {
  items: WorkspaceDiagnostic[]
  count: number
  truncated: boolean
}

const FAST_DIAGNOSTIC_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json', '.jsonc', '.css'
])

export function parseToolArgs(argumentsJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function normalizeDisplayPath(workspaceRoot: string, actualPath: string, external: boolean): string {
  if (external) return actualPath
  const rel = path.relative(workspaceRoot, actualPath).replace(/\\/g, '/')
  return rel || '.'
}

export async function resolveAndInspectPath(
  blackboard: Blackboard,
  rawPath: string
): Promise<ResolvedFileTarget> {
  const resolved = resolveWorkspacePath(blackboard, rawPath)
  const inspected = await inspectWorkspacePath(blackboard, rawPath)
  const realWorkspace = await fs.realpath(resolved.workspaceRoot).catch(() => path.resolve(resolved.workspaceRoot))
  const relPath = inspected.external
    ? inspected.actualPath
    : path.relative(realWorkspace, inspected.actualPath).replace(/\\/g, '/') || '.'

  return {
    absPath: resolved.absPath,
    actualPath: inspected.actualPath,
    relPath,
    displayPath: inspected.external ? inspected.actualPath : relPath,
    workspaceRoot: realWorkspace,
    external: inspected.external
  }
}

export function detectLineEndingAndBom(bytes: Buffer): DecodedTextContent {
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const payload = bom ? bytes.subarray(3) : bytes
  let raw: string
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(payload)
  } catch {
    throw new Error('Файл содержит не-UTF-8 данные или неподдерживаемую кодировку.')
  }

  let crlfCount = 0
  let lfOnlyCount = 0
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) === 10) {
      if (i > 0 && raw.charCodeAt(i - 1) === 13) crlfCount++
      else lfOnlyCount++
    }
  }
  const eol: '\r\n' | '\n' = crlfCount > lfOnlyCount ? '\r\n' : '\n'
  const text = raw.replace(/\r\n/g, '\n')
  return { text, eol, bom }
}

export function applyLineEndingAndBom(lfText: string, eol: '\r\n' | '\n', bom: boolean): Buffer {
  const normalized = lfText.replace(/\r\n/g, '\n')
  const finalStr = eol === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized
  const body = Buffer.from(finalStr, 'utf8')
  if (!bom) return body
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body])
}

function hashLookupKey(absPath: string): string {
  const resolved = path.resolve(absPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export async function hasFileBeenRead(blackboard: Blackboard | undefined, absPath: string): Promise<boolean> {
  if (!blackboard || typeof blackboard.getArtifact !== 'function') return false
  const map = blackboard.getArtifact('readFileHashes') as Map<string, string> | undefined
  if (!map || map.size === 0) return false
  const real = await fs.realpath(absPath).catch(() => path.resolve(absPath))
  return map.has(hashLookupKey(real))
}

export async function markFileRead(
  blackboard: Blackboard | undefined,
  absPath: string,
  sha256: string
): Promise<void> {
  await recordReadFileState(blackboard, absPath, sha256)
}

export async function ensureFreshForEdit(
  blackboard: Blackboard | undefined,
  absPath: string,
  displayPath: string,
  requirePriorRead = true
): Promise<string | null> {
  if (requirePriorRead) {
    const readBefore = await hasFileBeenRead(blackboard, absPath)
    if (!readBefore) {
      return `Ошибка: перед изменением существующего файла '${displayPath}' сначала прочитайте его через read_file.`
    }
  }
  return assertFileNotStale(blackboard, absPath, displayPath)
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  const prev = new Array<number>(n + 1)
  const curr = new Array<number>(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j]
  }
  return prev[n]
}

export async function findSimilarPaths(
  workspaceRoot: string,
  baseDir: string,
  requestedPath: string,
  limit = 5,
  options: { kind?: 'any' | 'file' | 'directory'; external?: boolean } = {}
): Promise<string[]> {
  const kind = options.kind ?? 'any'
  const cleanRequested = requestedPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  const reqBase = path.posix.basename(cleanRequested).toLowerCase()
  const reqStem = path.posix.basename(reqBase, path.posix.extname(reqBase))
  if (!reqBase) return []

  const candidateSet = new Set<string>()

  // Inspect existing sibling entries in baseDir (covers external paths too).
  try {
    const dirents = await fs.readdir(baseDir, { withFileTypes: true })
    for (const d of dirents) {
      if (d.name.startsWith('.') || d.name === 'node_modules') continue
      if (kind === 'file' && !d.isFile()) continue
      if (kind === 'directory' && !d.isDirectory()) continue
      const full = path.join(baseDir, d.name)
      const rel = options.external
        ? full
        : path.relative(workspaceRoot, full).replace(/\\/g, '/')
      if (rel && !rel.startsWith('..')) candidateSet.add(rel)
    }
  } catch {
    // baseDir may not exist; fall back to workspace walk below.
  }

  if (!options.external) {
    try {
      const dirsSeen = new Set<string>()
      let visited = 0
      await walkProject(workspaceRoot, workspaceRoot, undefined, undefined, async (_abs, rel) => {
        visited++
        if (kind !== 'directory') candidateSet.add(rel)
        if (kind !== 'file') {
          let dir = path.posix.dirname(rel)
          while (dir && dir !== '.' && !dirsSeen.has(dir)) {
            dirsSeen.add(dir)
            candidateSet.add(dir)
            dir = path.posix.dirname(dir)
          }
        }
        return visited >= 2000
      })
    } catch {
      // ignore walk failures
    }
  }

  const scored = [...candidateSet].map(rel => {
    const base = path.posix.basename(rel).toLowerCase()
    const stem = path.posix.basename(base, path.posix.extname(base))
    const fullDist = levenshtein(cleanRequested.toLowerCase(), rel.toLowerCase())
    const baseDist = levenshtein(reqBase, base)
    const stemDist = reqStem && stem ? levenshtein(reqStem, stem) : baseDist
    const stemBonus = reqStem && stem && reqStem === stem ? -4 : 0
    const containsBoost = (base.includes(reqBase) || reqBase.includes(base)) ? -3 : 0
    return { rel, score: Math.min(baseDist * 2, stemDist * 2, fullDist) + containsBoost + stemBonus }
  })

  scored.sort((a, b) => a.score - b.score || a.rel.localeCompare(b.rel))
  return scored
    .filter(item => item.score <= Math.max(4, Math.ceil(reqBase.length * 0.6)))
    .slice(0, limit)
    .map(item => item.rel)
}

export async function peekDirectoryCompact(
  dirPath: string,
  limit = 8
): Promise<{ total: number; summary: string } | null> {
  try {
    const dirents = await fs.readdir(dirPath, { withFileTypes: true })
    const visible = dirents
      .filter(d => !d.name.startsWith('.') && d.name !== 'node_modules')
      .sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1
        const bd = b.isDirectory() ? 0 : 1
        return ad - bd || a.name.localeCompare(b.name)
      })
    if (visible.length === 0) return { total: 0, summary: '' }
    const shown = visible.slice(0, limit).map(d => (d.isDirectory() ? `${d.name}/` : d.name))
    const extra = visible.length > limit ? ` (+${visible.length - limit})` : ''
    return { total: visible.length, summary: `${shown.join(', ')}${extra}` }
  } catch {
    return null
  }
}

export async function formatMissingPathError(
  label: string,
  target: ResolvedFileTarget,
  rawPath: string,
  options: { kind?: 'any' | 'file' | 'directory'; extraHint?: string } = {}
): Promise<string> {
  const suggestions = await findSimilarPaths(
    target.workspaceRoot,
    path.dirname(target.actualPath),
    rawPath,
    4,
    { kind: options.kind ?? 'any', external: target.external }
  )
  const parts: string[] = [`Ошибка: ${label} '${target.displayPath}' не найден.`]
  if (suggestions.length > 0) {
    parts.push(`Похожие: ${suggestions.join(', ')}.`)
  } else {
    const parentPeek = await peekDirectoryCompact(path.dirname(target.actualPath), 6)
    if (parentPeek && parentPeek.total > 0) {
      parts.push(`В родительской папке: ${parentPeek.summary}.`)
    }
  }
  if (options.extraHint) parts.push(options.extraHint)
  return parts.join(' ')
}

function joinNotebookField(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').join('')
  return ''
}

export function extractIpynbText(bytes: Buffer): string {
  const parsed = JSON.parse(bytes.toString('utf8')) as {
    cells?: Array<{
      cell_type?: string
      execution_count?: number | null
      source?: unknown
      outputs?: Array<{
        output_type?: string
        text?: unknown
        ename?: string
        evalue?: string
        data?: Record<string, unknown>
      }>
    }>
  }

  if (!parsed || !Array.isArray(parsed.cells)) {
    throw new Error('Некорректный формат Jupyter Notebook (.ipynb).')
  }

  const parts: string[] = []
  parsed.cells.forEach((cell, idx) => {
    const kind = cell.cell_type || 'unknown'
    const exec = kind === 'code' && typeof cell.execution_count === 'number' ? ` #${cell.execution_count}` : ''
    const source = joinNotebookField(cell.source).trimEnd()
    parts.push(`--- Ячейка ${idx + 1} [${kind}${exec}] ---`)
    if (source) parts.push(source)

    if (Array.isArray(cell.outputs) && cell.outputs.length > 0) {
      const outLines: string[] = []
      for (const out of cell.outputs.slice(0, 5)) {
        if (out.output_type === 'error') {
          outLines.push(`${out.ename || 'Error'}: ${out.evalue || ''}`.trim())
        } else {
          const streamText = joinNotebookField(out.text).trimEnd()
          const plainData = out.data ? joinNotebookField(out.data['text/plain']).trimEnd() : ''
          const snippet = streamText || plainData
          if (snippet) {
            outLines.push(snippet.length > 600 ? `${snippet.slice(0, 600)}…` : snippet)
          }
        }
      }
      if (outLines.length > 0) {
        parts.push(`[Вывод]:\n${outLines.join('\n')}`)
      }
    }
  })

  return parts.join('\n\n')
}

export async function collectPostEditDiagnostics(
  workspaceRoot: string,
  relPath: string,
  external: boolean,
  signal?: AbortSignal
): Promise<PostEditDiagnosticsResult | null> {
  if (external) return null
  const ext = path.extname(relPath).toLowerCase()
  if (!FAST_DIAGNOSTIC_EXTENSIONS.has(ext)) return null

  try {
    const res = await diagnoseWorkspaceFile(workspaceRoot, relPath, signal, false)
    if (!res.supported) return null
    const items = res.items.slice(0, 10)
    return {
      items,
      count: res.items.length,
      truncated: Boolean(res.truncated || res.items.length > 10)
    }
  } catch {
    return null
  }
}

export function formatDiagnosticsNote(diag: PostEditDiagnosticsResult | null): string {
  if (!diag || diag.count === 0) return ''
  const lines = diag.items.map(item => `  ${item.line}:${item.column} [${item.category}] ${item.message}`)
  const more = diag.count > diag.items.length ? `\n  ... и ещё ${diag.count - diag.items.length}` : ''
  return `\n\nДиагностика после правки (${diag.count}):\n${lines.join('\n')}${more}`
}
