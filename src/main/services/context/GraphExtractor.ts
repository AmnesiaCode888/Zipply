import * as path from 'path'
import type { CodeEdgeType } from '../../../shared/codeContext'
import type { ParsedChunk, RawCall, RawImport } from './AstChunker'

export interface CodeEdgeRecord {
  sourceChunkId: string
  targetChunkId: string | null
  targetPath: string
  targetSymbol: string | null
  edgeType: CodeEdgeType
  weight: number
}

const RESOLVABLE_EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs', '.py']

function resolveImportToFilePath(
  sourceFilePath: string,
  specifier: string,
  knownFiles: ReadonlySet<string>
): string | null {
  if (!specifier.startsWith('.')) {
    // Try Python dotted module resolution (e.g. "app.utils" -> "app/utils.py")
    if (!specifier.includes('/') && specifier.includes('.')) {
      const pyPath = specifier.replace(/\./g, '/') + '.py'
      if (knownFiles.has(pyPath)) return pyPath
      const pyInit = specifier.replace(/\./g, '/') + '/__init__.py'
      if (knownFiles.has(pyInit)) return pyInit
    }
    return null
  }

  const baseDir = path.posix.dirname(sourceFilePath.replace(/\\/g, '/'))
  const joined = path.posix.normalize(path.posix.join(baseDir, specifier))

  for (const ext of RESOLVABLE_EXTENSIONS) {
    const candidate = `${joined}${ext}`
    if (knownFiles.has(candidate)) return candidate
  }
  for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.py']) {
    const indexCandidate = path.posix.join(joined, ext === '.py' ? '__init__.py' : `index${ext}`)
    if (knownFiles.has(indexCandidate)) return indexCandidate
  }
  return null
}

/**
 * Resolves raw AST imports and call sites into normalized chunk-level graph edges.
 */
export function buildCodeEdges(
  allChunks: readonly Pick<ParsedChunk, 'id' | 'filePath' | 'symbolName'>[],
  importsByFile: ReadonlyMap<string, readonly RawImport[]>,
  callsByFile: ReadonlyMap<string, readonly RawCall[]>
): CodeEdgeRecord[] {
  const knownFiles = new Set<string>()
  const chunksByFile = new Map<string, Array<Pick<ParsedChunk, 'id' | 'filePath' | 'symbolName'>>>()
  const chunksBySymbol = new Map<string, Array<Pick<ParsedChunk, 'id' | 'filePath' | 'symbolName'>>>()

  for (const chunk of allChunks) {
    knownFiles.add(chunk.filePath)
    const fileList = chunksByFile.get(chunk.filePath) ?? []
    fileList.push(chunk)
    chunksByFile.set(chunk.filePath, fileList)

    const symList = chunksBySymbol.get(chunk.symbolName) ?? []
    symList.push(chunk)
    chunksBySymbol.set(chunk.symbolName, symList)
  }

  const edges: CodeEdgeRecord[] = []
  const seen = new Set<string>()
  const pushEdge = (edge: CodeEdgeRecord): void => {
    const key = `${edge.sourceChunkId}|${edge.targetChunkId ?? ''}|${edge.targetPath}|${edge.targetSymbol ?? ''}|${edge.edgeType}`
    if (seen.has(key)) return
    seen.add(key)
    edges.push(edge)
  }

  const importedSymbolsByFile = new Map<string, Map<string, string>>()

  for (const [filePath, rawImports] of importsByFile) {
    const sourceChunks = chunksByFile.get(filePath) ?? []
    const anchorChunk = sourceChunks[0]
    if (!anchorChunk) continue

    const symMap = new Map<string, string>()
    importedSymbolsByFile.set(filePath, symMap)

    for (const imp of rawImports) {
      const targetPath = resolveImportToFilePath(filePath, imp.specifier, knownFiles)
      if (!targetPath || targetPath === filePath) continue

      const targetChunks = chunksByFile.get(targetPath) ?? []
      if (imp.symbols.length === 0) {
        const targetAnchor = targetChunks[0]
        pushEdge({
          sourceChunkId: anchorChunk.id,
          targetChunkId: targetAnchor?.id ?? null,
          targetPath,
          targetSymbol: targetAnchor?.symbolName ?? null,
          edgeType: 'import',
          weight: 0.7
        })
        continue
      }

      for (const sym of imp.symbols) {
        symMap.set(sym, targetPath)
        const matchingTarget = targetChunks.find(c => c.symbolName === sym) ?? targetChunks[0]
        pushEdge({
          sourceChunkId: anchorChunk.id,
          targetChunkId: matchingTarget?.id ?? null,
          targetPath,
          targetSymbol: sym,
          edgeType: 'import',
          weight: 0.85
        })
      }
    }
  }

  for (const [filePath, rawCalls] of callsByFile) {
    const importedMap = importedSymbolsByFile.get(filePath)
    for (const call of rawCalls) {
      const preferredTargetFile = importedMap?.get(call.calleeName)
      let targetChunk: Pick<ParsedChunk, 'id' | 'filePath' | 'symbolName'> | undefined
      if (preferredTargetFile) {
        targetChunk = chunksByFile.get(preferredTargetFile)?.find(c => c.symbolName === call.calleeName)
      }
      if (!targetChunk) {
        const candidates = chunksBySymbol.get(call.calleeName)
        if (candidates && candidates.length === 1 && candidates[0].id !== call.sourceChunkId) {
          targetChunk = candidates[0]
        }
      }
      if (!targetChunk || targetChunk.id === call.sourceChunkId) continue

      pushEdge({
        sourceChunkId: call.sourceChunkId,
        targetChunkId: targetChunk.id,
        targetPath: targetChunk.filePath,
        targetSymbol: targetChunk.symbolName,
        edgeType: 'call',
        weight: 1.0
      })
    }
  }

  return edges
}
