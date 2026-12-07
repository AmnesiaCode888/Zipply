import type { CompressionLevel } from '../../../shared/codeContext'
import { estimateTokens } from './AstChunker'

export interface CompressibleChunk {
  id: string
  filePath: string
  symbolName: string
  parentSymbol: string | null
  kind: string
  startLine: number
  endLine: number
  content: string
  signature: string
  docstring: string
  summary: string
}

function formatWithLineNumbers(content: string, startLine: number): string {
  const lines = content.split(/\r?\n/)
  return lines.map((line, idx) => `${startLine + idx}: ${line}`).join('\n')
}

function buildStructuralPreview(chunk: CompressibleChunk, maxLines = 10): string {
  const lines = chunk.content.split(/\r?\n/)
  if (lines.length <= maxLines) {
    return formatWithLineNumbers(chunk.content, chunk.startLine)
  }
  const head = lines.slice(0, maxLines).map((line, idx) => `${chunk.startLine + idx}: ${line}`).join('\n')
  const omitted = lines.length - maxLines
  return `${head}\n... (+${omitted} lines; use context_search(action="expand", chunk_id="${chunk.id}") for full body)`
}

/**
 * Formats a code chunk according to the active compression level.
 */
export function formatCompressedChunk(
  chunk: CompressibleChunk,
  rankIndex: number,
  level: CompressionLevel,
  sourceNote?: string
): string {
  const qualifiedSymbol = chunk.parentSymbol ? `${chunk.parentSymbol}.${chunk.symbolName}` : chunk.symbolName
  const header = `[${chunk.id}] ${chunk.filePath}:${chunk.startLine}-${chunk.endLine} (${chunk.kind} ${qualifiedSymbol})${sourceNote ? ` · ${sourceNote}` : ''}`

  if (level === 'max') {
    const doc = chunk.docstring ? ` // ${chunk.docstring.slice(0, 120)}` : ''
    return `${header}\n  ${chunk.signature}${doc}`
  }

  if (level === 'off' || (level === 'lite' && rankIndex < 2)) {
    const doc = chunk.docstring ? `/** ${chunk.docstring} */\n` : ''
    return `${header}\n${doc}${formatWithLineNumbers(chunk.content, chunk.startLine)}`
  }

  if (level === 'lite') {
    const doc = chunk.docstring ? `Doc: ${chunk.docstring}\n` : ''
    return `${header}\n${doc}${buildStructuralPreview(chunk, 14)}`
  }

  // standard
  const parts = [header, `Signature: ${chunk.signature}`]
  if (chunk.docstring) parts.push(`Doc: ${chunk.docstring}`)
  if (chunk.summary) parts.push(`Summary: ${chunk.summary}`)
  parts.push(buildStructuralPreview(chunk, 8))
  return parts.join('\n')
}

export function formatExpandedChunk(chunk: CompressibleChunk): string {
  const qualifiedSymbol = chunk.parentSymbol ? `${chunk.parentSymbol}.${chunk.symbolName}` : chunk.symbolName
  return `[${chunk.id}] ${chunk.filePath}:${chunk.startLine}-${chunk.endLine} (${chunk.kind} ${qualifiedSymbol})\n${formatWithLineNumbers(chunk.content, chunk.startLine)}`
}

export function countFormattedTokens(text: string): number {
  return estimateTokens(text)
}
