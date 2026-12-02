import { createHash } from 'crypto'
import * as path from 'path'
import * as ts from 'typescript'
import type { CodeChunkKind } from '../../../shared/codeContext'

export interface ParsedChunk {
  id: string
  filePath: string
  symbolName: string
  parentSymbol: string | null
  kind: CodeChunkKind
  startLine: number
  endLine: number
  content: string
  signature: string
  docstring: string
  contentHash: string
  tokenCount: number
  calls: string[]
}

export interface RawImport {
  sourcePath: string
  specifier: string
  symbols: string[]
}

export interface RawCall {
  sourceChunkId: string
  calleeName: string
}

export interface FileChunkResult {
  language: string
  chunks: ParsedChunk[]
  rawImports: RawImport[]
  rawCalls: RawCall[]
}

const MAX_CHUNK_LINES = 200
const FALLBACK_WINDOW_LINES = 120
const FALLBACK_OVERLAP_LINES = 10

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.cs': 'csharp',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.php': 'php',
  '.kt': 'kotlin',
  '.swift': 'swift',
  '.css': 'css',
  '.scss': 'scss',
  '.md': 'markdown',
  '.json': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.html': 'html',
  '.sql': 'sql',
  '.sh': 'shell',
  '.ps1': 'powershell'
}

export function detectLanguage(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase()
  return EXTENSION_LANGUAGE_MAP[ext] ?? (ext ? ext.slice(1) : 'text')
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function makeChunkId(filePath: string, kind: CodeChunkKind, symbolName: string, startLine: number): string {
  const raw = `${filePath}::${kind}::${symbolName}::${startLine}`
  return `chk_${sha256(raw).slice(0, 16)}`
}

function buildChunk(
  filePath: string,
  symbolName: string,
  parentSymbol: string | null,
  kind: CodeChunkKind,
  startLine: number,
  endLine: number,
  content: string,
  signature: string,
  docstring: string,
  calls: string[] = []
): ParsedChunk {
  return {
    id: makeChunkId(filePath, kind, symbolName, startLine),
    filePath,
    symbolName,
    parentSymbol,
    kind,
    startLine,
    endLine,
    content,
    signature: signature.trim() || `${kind} ${symbolName}`,
    docstring: docstring.trim(),
    contentHash: sha256(content),
    tokenCount: estimateTokens(content),
    calls
  }
}

function splitLargeChunk(chunk: ParsedChunk, lines: string[]): ParsedChunk[] {
  const lineCount = chunk.endLine - chunk.startLine + 1
  if (lineCount <= MAX_CHUNK_LINES) return [chunk]

  const parts: ParsedChunk[] = []
  let cursor = chunk.startLine
  let partIdx = 1
  while (cursor <= chunk.endLine) {
    const partEnd = Math.min(chunk.endLine, cursor + MAX_CHUNK_LINES - 1)
    const slice = lines.slice(cursor - 1, partEnd).join('\n')
    const partName = partIdx === 1 ? chunk.symbolName : `${chunk.symbolName}#part${partIdx}`
    parts.push(
      buildChunk(
        chunk.filePath,
        partName,
        chunk.parentSymbol,
        chunk.kind,
        cursor,
        partEnd,
        slice,
        chunk.signature,
        partIdx === 1 ? chunk.docstring : '',
        chunk.calls
      )
    )
    if (partEnd >= chunk.endLine) break
    cursor = partEnd - FALLBACK_OVERLAP_LINES + 1
    partIdx++
  }
  return parts
}

function extractLeadingJsDoc(sourceText: string, node: ts.Node): string {
  const ranges = ts.getLeadingCommentRanges(sourceText, node.getFullStart())
  if (!ranges?.length) return ''
  const docs: string[] = []
  for (const range of ranges) {
    const raw = sourceText.slice(range.pos, range.end).trim()
    if (raw.startsWith('/**')) {
      const cleaned = raw
        .replace(/^\/\*\*/, '')
        .replace(/\*\/$/, '')
        .split(/\r?\n/)
        .map(line => line.replace(/^\s*\*\s?/, '').trim())
        .filter(Boolean)
        .join(' ')
      if (cleaned) docs.push(cleaned)
    }
  }
  return docs.join(' ')
}

function collectCallsInNode(node: ts.Node): string[] {
  const calls = new Set<string>()
  const visit = (cur: ts.Node): void => {
    if (ts.isCallExpression(cur)) {
      const expr = cur.expression
      if (ts.isIdentifier(expr)) {
        calls.add(expr.text)
      } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
        calls.add(expr.name.text)
      }
    } else if (ts.isNewExpression(cur) && ts.isIdentifier(cur.expression)) {
      calls.add(cur.expression.text)
    }
    ts.forEachChild(cur, visit)
  }
  ts.forEachChild(node, visit)
  return Array.from(calls)
}

function extractSignatureFromNode(sourceText: string, node: ts.Node): string {
  const start = node.getStart()
  const full = sourceText.slice(start, node.getEnd())
  const braceIdx = full.indexOf('{')
  const header = braceIdx > 0 ? full.slice(0, braceIdx) : full.split(/\r?\n/)[0] ?? full
  return header.replace(/\s+/g, ' ').trim().slice(0, 260)
}

function chunkTypeScriptAst(relPath: string, content: string, language: string): FileChunkResult {
  const lines = content.split(/\r?\n/)
  const scriptKind = language === 'tsx'
    ? ts.ScriptKind.TSX
    : language === 'jsx'
      ? ts.ScriptKind.JSX
      : language === 'javascript'
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS

  const sourceFile = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind)
  const chunks: ParsedChunk[] = []
  const rawImports: RawImport[] = []
  const rawCalls: RawCall[] = []

  const addNodeChunk = (
    node: ts.Node,
    symbolName: string,
    parentSymbol: string | null,
    kind: CodeChunkKind,
    signatureOverride?: string
  ): void => {
    const startLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
    const endLine = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1
    const text = lines.slice(startLine - 1, endLine).join('\n')
    if (!text.trim()) return
    const docstring = extractLeadingJsDoc(content, node)
    const signature = signatureOverride ?? extractSignatureFromNode(content, node)
    const calls = collectCallsInNode(node)
    const baseChunk = buildChunk(relPath, symbolName, parentSymbol, kind, startLine, endLine, text, signature, docstring, calls)
    for (const part of splitLargeChunk(baseChunk, lines)) {
      chunks.push(part)
      for (const callee of part.calls) {
        rawCalls.push({ sourceChunkId: part.id, calleeName: callee })
      }
    }
  }

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const symbols: string[] = []
      const clause = stmt.importClause
      if (clause?.name) symbols.push(clause.name.text)
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          symbols.push(clause.namedBindings.name.text)
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            symbols.push(el.name.text)
          }
        }
      }
      rawImports.push({
        sourcePath: relPath,
        specifier: stmt.moduleSpecifier.text,
        symbols
      })
      continue
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      addNodeChunk(stmt, stmt.name.text, null, 'function')
      continue
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text
      addNodeChunk(stmt, className, null, 'class')
      for (const member of stmt.members) {
        if ((ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) && member.name) {
          const methodName = member.name.getText(sourceFile)
          addNodeChunk(member, methodName, className, 'method')
        } else if (ts.isConstructorDeclaration(member)) {
          addNodeChunk(member, 'constructor', className, 'method')
        }
      }
      continue
    }

    if (ts.isInterfaceDeclaration(stmt)) {
      addNodeChunk(stmt, stmt.name.text, null, 'interface')
      continue
    }

    if (ts.isTypeAliasDeclaration(stmt)) {
      addNodeChunk(stmt, stmt.name.text, null, 'type')
      continue
    }

    if (ts.isEnumDeclaration(stmt)) {
      addNodeChunk(stmt, stmt.name.text, null, 'enum')
      continue
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          addNodeChunk(stmt, decl.name.text, null, 'function')
        }
      }
    }
  }

  if (chunks.length === 0 && content.trim()) {
    const base = buildChunk(
      relPath,
      path.basename(relPath),
      null,
      'module',
      1,
      lines.length,
      content,
      `module ${relPath}`,
      '',
      collectCallsInNode(sourceFile)
    )
    for (const part of splitLargeChunk(base, lines)) {
      chunks.push(part)
      for (const callee of part.calls) {
        rawCalls.push({ sourceChunkId: part.id, calleeName: callee })
      }
    }
  }

  return { language, chunks, rawImports, rawCalls }
}

function extractPythonCalls(text: string): string[] {
  const calls = new Set<string>()
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const name = m[1]
    if (!['def', 'class', 'if', 'elif', 'while', 'for', 'return', 'print', 'len', 'str', 'int', 'list', 'dict', 'set'].includes(name)) {
      calls.add(name)
    }
  }
  return Array.from(calls)
}

function chunkPython(relPath: string, content: string): FileChunkResult {
  const lines = content.split(/\r?\n/)
  const chunks: ParsedChunk[] = []
  const rawImports: RawImport[] = []
  const rawCalls: RawCall[] = []

  for (const line of lines) {
    const fromMatch = /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(line)
    if (fromMatch) {
      const symbols = fromMatch[2].split(',').map(s => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean)
      rawImports.push({ sourcePath: relPath, specifier: fromMatch[1], symbols })
      continue
    }
    const importMatch = /^\s*import\s+(.+)$/.exec(line)
    if (importMatch) {
      for (const part of importMatch[1].split(',')) {
        const mod = part.trim().split(/\s+as\s+/)[0].trim()
        if (mod) rawImports.push({ sourcePath: relPath, specifier: mod, symbols: [mod] })
      }
    }
  }

  const declRegex = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))?.*:/
  const headers: Array<{ indent: number; kind: CodeChunkKind; name: string; lineIdx: number }> = []
  for (let i = 0; i < lines.length; i++) {
    const m = declRegex.exec(lines[i])
    if (m) {
      headers.push({
        indent: m[1].length,
        kind: m[2] === 'class' ? 'class' : m[1].length > 0 ? 'method' : 'function',
        name: m[3],
        lineIdx: i
      })
    }
  }

  let currentClass: { name: string; indent: number } | null = null
  for (let h = 0; h < headers.length; h++) {
    const cur = headers[h]
    if (cur.kind === 'class') {
      currentClass = { name: cur.name, indent: cur.indent }
    } else if (currentClass && cur.indent <= currentClass.indent) {
      currentClass = null
    }

    let endIdx = lines.length - 1
    for (let j = cur.lineIdx + 1; j < lines.length; j++) {
      const trimmed = lines[j].trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const indent = lines[j].length - lines[j].trimStart().length
      if (indent <= cur.indent) {
        endIdx = j - 1
        break
      }
    }
    while (endIdx > cur.lineIdx && !lines[endIdx].trim()) endIdx--

    const slice = lines.slice(cur.lineIdx, endIdx + 1).join('\n')
    const signature = lines[cur.lineIdx].trim()
    let docstring = ''
    const nextLine = lines[cur.lineIdx + 1]?.trim() ?? ''
    if (nextLine.startsWith('"""') || nextLine.startsWith("'''")) {
      docstring = nextLine.replace(/^("""|''')|("""|''')$/g, '').trim()
    }
    const parent = cur.kind === 'method' && currentClass ? currentClass.name : null
    const calls = extractPythonCalls(slice)
    const base = buildChunk(relPath, cur.name, parent, cur.kind, cur.lineIdx + 1, endIdx + 1, slice, signature, docstring, calls)
    for (const part of splitLargeChunk(base, lines)) {
      chunks.push(part)
      for (const callee of part.calls) {
        rawCalls.push({ sourceChunkId: part.id, calleeName: callee })
      }
    }
  }

  if (chunks.length === 0 && content.trim()) {
    return chunkFallbackText(relPath, content, 'python', rawImports)
  }

  return { language: 'python', chunks, rawImports, rawCalls }
}

function chunkBraceLanguage(relPath: string, content: string, language: string): FileChunkResult {
  const lines = content.split(/\r?\n/)
  const chunks: ParsedChunk[] = []
  const rawImports: RawImport[] = []
  const rawCalls: RawCall[] = []

  // Simple import/include extraction
  for (const line of lines) {
    const includeMatch = /^\s*#include\s+["<]([^">]+)[">]/.exec(line)
    if (includeMatch) rawImports.push({ sourcePath: relPath, specifier: includeMatch[1], symbols: [] })
    const useMatch = /^\s*(?:use|import)\s+["']?([A-Za-z0-9_./:-]+)["']?/.exec(line)
    if (useMatch) rawImports.push({ sourcePath: relPath, specifier: useMatch[1], symbols: [] })
  }

  const declPattern = /^\s*(?:pub\s+|export\s+|public\s+|private\s+|protected\s+|static\s+|async\s+|virtual\s+|override\s+)*(func|fn|class|struct|interface|enum|trait|impl)\s+([A-Za-z_][A-Za-z0-9_]*)/
  for (let i = 0; i < lines.length; i++) {
    const m = declPattern.exec(lines[i])
    if (!m) continue
    const rawKind = m[1]
    const name = m[2]
    const kind: CodeChunkKind =
      rawKind === 'class' || rawKind === 'struct' || rawKind === 'impl'
        ? 'class'
        : rawKind === 'interface' || rawKind === 'trait'
          ? 'interface'
          : rawKind === 'enum'
            ? 'enum'
            : 'function'

    let braceDepth = 0
    let foundOpen = false
    let endIdx = Math.min(lines.length - 1, i + MAX_CHUNK_LINES - 1)
    for (let j = i; j < lines.length; j++) {
      for (const ch of lines[j]) {
        if (ch === '{') {
          braceDepth++
          foundOpen = true
        } else if (ch === '}') {
          braceDepth--
        }
      }
      if (foundOpen && braceDepth <= 0) {
        endIdx = j
        break
      }
    }

    const slice = lines.slice(i, endIdx + 1).join('\n')
    const base = buildChunk(relPath, name, null, kind, i + 1, endIdx + 1, slice, lines[i].trim(), '', [])
    for (const part of splitLargeChunk(base, lines)) {
      chunks.push(part)
    }
    if (kind !== 'class') i = endIdx
  }

  if (chunks.length === 0 && content.trim()) {
    return chunkFallbackText(relPath, content, language, rawImports)
  }
  return { language, chunks, rawImports, rawCalls }
}

function chunkFallbackText(
  relPath: string,
  content: string,
  language: string,
  rawImports: RawImport[] = []
): FileChunkResult {
  const lines = content.split(/\r?\n/)
  const chunks: ParsedChunk[] = []
  if (!content.trim()) return { language, chunks, rawImports, rawCalls: [] }

  if (language === 'markdown') {
    const headings: Array<{ title: string; lineIdx: number }> = []
    for (let i = 0; i < lines.length; i++) {
      const m = /^(#{1,4})\s+(.+)$/.exec(lines[i])
      if (m) headings.push({ title: m[2].trim(), lineIdx: i })
    }
    if (headings.length > 0) {
      for (let h = 0; h < headings.length; h++) {
        const start = headings[h].lineIdx
        const end = h + 1 < headings.length ? headings[h + 1].lineIdx - 1 : lines.length - 1
        const slice = lines.slice(start, end + 1).join('\n')
        const base = buildChunk(relPath, headings[h].title, null, 'section', start + 1, end + 1, slice, lines[start].trim(), '')
        chunks.push(...splitLargeChunk(base, lines))
      }
      return { language, chunks, rawImports, rawCalls: [] }
    }
  }

  let cursor = 0
  let idx = 1
  while (cursor < lines.length) {
    const end = Math.min(lines.length - 1, cursor + FALLBACK_WINDOW_LINES - 1)
    const slice = lines.slice(cursor, end + 1).join('\n')
    const symbolName = idx === 1 ? path.basename(relPath) : `${path.basename(relPath)}#${idx}`
    chunks.push(
      buildChunk(
        relPath,
        symbolName,
        null,
        idx === 1 ? 'module' : 'block',
        cursor + 1,
        end + 1,
        slice,
        `${relPath}:${cursor + 1}-${end + 1}`,
        ''
      )
    )
    if (end >= lines.length - 1) break
    cursor = end - FALLBACK_OVERLAP_LINES + 1
    idx++
  }

  return { language, chunks, rawImports, rawCalls: [] }
}

/**
 * Parses a source file into semantic AST/structural chunks, imports, and call references.
 */
export function chunkSourceFile(relPath: string, content: string): FileChunkResult {
  const language = detectLanguage(relPath)
  if (language === 'typescript' || language === 'tsx' || language === 'javascript' || language === 'jsx') {
    return chunkTypeScriptAst(relPath, content, language)
  }
  if (language === 'python') {
    return chunkPython(relPath, content)
  }
  if (['go', 'rust', 'java', 'csharp', 'c', 'cpp', 'php', 'kotlin', 'swift'].includes(language)) {
    return chunkBraceLanguage(relPath, content, language)
  }
  return chunkFallbackText(relPath, content, language)
}
