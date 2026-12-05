import { formatHashlinedLines } from './hashline'

export interface StringEditInput {
  old_string: string
  new_string: string
  replace_all?: boolean
}

export type FuzzyStrategy = 'exact' | 'trim_trailing' | 'dedent' | 'normalized_trimmed'

interface LineMatch {
  startLineIdx: number
  endLineIdx: number
  baseIndent: string
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) line++
  }
  return line
}

function findExactCharMatches(text: string, needle: string): number[] {
  const offsets: number[] = []
  let from = 0
  while (from <= text.length) {
    const idx = text.indexOf(needle, from)
    if (idx === -1) break
    offsets.push(idx)
    from = idx + Math.max(1, needle.length)
  }
  return offsets
}

function commonIndent(lines: readonly string[]): string {
  let prefix: string | null = null
  for (const line of lines) {
    if (!line.trim()) continue
    const match = /^[ \t]*/.exec(line)
    const indent = match ? match[0] : ''
    if (prefix === null) {
      prefix = indent
    } else {
      let len = 0
      const maxLen = Math.min(prefix.length, indent.length)
      while (len < maxLen && prefix[len] === indent[len]) len++
      prefix = prefix.slice(0, len)
    }
  }
  return prefix ?? ''
}

function stripIndent(lines: readonly string[], indent: string): string[] {
  if (!indent) return [...lines]
  return lines.map(line => (line.startsWith(indent) ? line.slice(indent.length) : line.trimStart()))
}

function applyIndent(lines: readonly string[], indent: string): string[] {
  if (!indent) return [...lines]
  return lines.map(line => (line.length === 0 ? '' : `${indent}${line}`))
}

function normalizeTypographic(line: string): string {
  return line
    .trim()
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
}

function findLineMatches(
  fileLines: readonly string[],
  needleLines: readonly string[],
  strategy: Exclude<FuzzyStrategy, 'exact'>
): LineMatch[] {
  if (needleLines.length === 0 || needleLines.length > fileLines.length) return []
  const matches: LineMatch[] = []

  const needleCommonIndent = strategy === 'dedent' ? commonIndent(needleLines) : ''
  const normalizedNeedle = strategy === 'trim_trailing'
    ? needleLines.map(l => l.replace(/[ \t]+$/u, ''))
    : strategy === 'dedent'
      ? stripIndent(needleLines, needleCommonIndent)
      : needleLines.map(normalizeTypographic)

  for (let start = 0; start <= fileLines.length - needleLines.length; start++) {
    const window = fileLines.slice(start, start + needleLines.length)
    const windowIndent = commonIndent(window)
    const normalizedWindow = strategy === 'trim_trailing'
      ? window.map(l => l.replace(/[ \t]+$/u, ''))
      : strategy === 'dedent'
        ? stripIndent(window, windowIndent)
        : window.map(normalizeTypographic)

    let equal = true
    for (let j = 0; j < normalizedNeedle.length; j++) {
      if (normalizedWindow[j] !== normalizedNeedle[j]) {
        equal = false
        break
      }
    }
    if (equal) {
      matches.push({ startLineIdx: start, endLineIdx: start + needleLines.length - 1, baseIndent: windowIndent })
      start += needleLines.length - 1
    }
  }
  return matches
}

function extractHintTokens(lines: readonly string[]): Set<string> {
  const tokens = new Set<string>()
  for (const line of lines) {
    for (const token of line.toLowerCase().match(/[a-zа-яё0-9_]{2,}/giu) ?? []) {
      tokens.add(token)
    }
  }
  return tokens
}

const HASH_LINE_PREFIX_RE = /^\s*\d+#[0-9A-Za-z]{2}\|/u

function hasAnyAnchorPrefix(text: string): boolean {
  return text.split('\n').some(l => HASH_LINE_PREFIX_RE.test(l))
}

function clampPreview(text: string, maxLen = 100): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text
}

function findFirstLineMismatch(
  fileLines: readonly string[],
  startIdx: number,
  needleLines: readonly string[]
): string {
  const limit = Math.min(needleLines.length, fileLines.length - startIdx)
  for (let i = 0; i < limit; i++) {
    const fileTrimmed = fileLines[startIdx + i].trim()
    const needleTrimmed = needleLines[i].trim()
    if (fileTrimmed !== needleTrimmed) {
      return `Первое расхождение на строке ${startIdx + i + 1}: в файле «${clampPreview(fileTrimmed, 90)}», в old_string «${clampPreview(needleTrimmed, 90)}».`
    }
  }
  return ''
}

function findClosestWindowHint(fileLines: readonly string[], needleLines: readonly string[]): string {
  if (fileLines.length === 0 || (fileLines.length === 1 && fileLines[0] === '')) {
    return 'Файл пуст — для добавления содержимого используйте write_file.'
  }

  const needleTokens = extractHintTokens(needleLines)
  if (needleTokens.size === 0) return ''

  const winSize = Math.min(Math.max(needleLines.length, 3), 16, fileLines.length)
  let bestScore = 0
  let bestStart = -1

  // Limit scan on huge files to keep failure handling fast and bounded.
  const maxStart = Math.min(fileLines.length - winSize, 20000)
  for (let start = 0; start <= maxStart; start++) {
    const windowLines = fileLines.slice(start, start + winSize)
    const winTokens = extractHintTokens(windowLines)
    if (winTokens.size === 0) continue
    let overlap = 0
    for (const t of needleTokens) {
      if (winTokens.has(t)) overlap++
    }
    const score = overlap / Math.max(needleTokens.size, Math.ceil(winTokens.size * 0.6))
    if (score > bestScore) {
      bestScore = score
      bestStart = start
    }
  }

  if (bestStart === -1 || bestScore < 0.25) return ''

  const mismatchNote = bestScore >= 0.35 ? findFirstLineMismatch(fileLines, bestStart, needleLines) : ''
  const fromIdx = Math.max(0, bestStart - 1)
  const toIdx = Math.min(fileLines.length, bestStart + winSize + 1)
  const snippetLines = formatHashlinedLines(fileLines.slice(fromIdx, toIdx), fromIdx + 1)
  let snippet = snippetLines.join('\n')
  if (snippet.length > 900) snippet = `${snippet.slice(0, 900)}…`
  return [
    mismatchNote,
    `Ближайший фрагмент (строки ${fromIdx + 1}–${toIdx}):\n${snippet}`
  ].filter(Boolean).join('\n')
}

function formatLineMatchesError(fileLines: readonly string[], lineNumbers: readonly number[]): string {
  const shown = lineNumbers.slice(0, 10).join(', ')
  const extra = lineNumbers.length > 10 ? ` и ещё ${lineNumbers.length - 10}` : ''
  const previewAnchors = lineNumbers
    .slice(0, 3)
    .map(ln => {
      const from = Math.max(1, ln - 1)
      const to = Math.min(fileLines.length, ln + 1)
      const clamped = fileLines.slice(from - 1, to).map(t => clampPreview(t, 100))
      return formatHashlinedLines(clamped, from).join('\n')
    })
    .join('\n---\n')
  return `Ошибка: фрагмент old_string найден ${lineNumbers.length} раз (строки: ${shown}${extra}). Добавьте окружающий контекст, укажите replace_all: true или используйте anchor_edits.\nЯкоря совпадений:\n${previewAnchors}`
}

function applySingleEdit(
  content: string,
  edit: StringEditInput
): { ok: true; content: string; replacements: number; strategy: FuzzyStrategy } | { ok: false; error: string } {
  const oldStr = edit.old_string.replace(/\r\n/g, '\n')
  const newStr = edit.new_string.replace(/\r\n/g, '\n')
  const replaceAll = edit.replace_all === true

  if (hasAnyAnchorPrefix(newStr)) {
    return {
      ok: false,
      error: "Ошибка: new_string содержит префиксы 'НОМЕР#ХЭШ|' из read_file. Уберите их, чтобы не записать служебные якоря в файл."
    }
  }

  if (!oldStr) {
    return { ok: false, error: 'Ошибка: old_string не должен быть пустым. Для создания или полной перезаписи используйте write_file.' }
  }
  if (oldStr === newStr) {
    return { ok: false, error: 'Ошибка: old_string и new_string совпадают — изменения не требуются.' }
  }

  // Stage 1: Exact substring match
  const fileLines = content.split('\n')
  const exactOffsets = findExactCharMatches(content, oldStr)
  if (exactOffsets.length > 0) {
    if (exactOffsets.length > 1 && !replaceAll) {
      return {
        ok: false,
        error: formatLineMatchesError(fileLines, exactOffsets.map(offset => lineNumberAtOffset(content, offset)))
      }
    }
    if (replaceAll) {
      return {
        ok: true,
        content: content.split(oldStr).join(newStr),
        replacements: exactOffsets.length,
        strategy: 'exact'
      }
    }
    const at = exactOffsets[0]
    return {
      ok: true,
      content: `${content.slice(0, at)}${newStr}${content.slice(at + oldStr.length)}`,
      replacements: 1,
      strategy: 'exact'
    }
  }

  const needleLines = oldStr.split('\n')
  const newLines = newStr.split('\n')

  // Stage 2: Trailing-whitespace tolerant line match
  const trimMatches = findLineMatches(fileLines, needleLines, 'trim_trailing')
  if (trimMatches.length > 0) {
    if (trimMatches.length > 1 && !replaceAll) {
      return { ok: false, error: formatLineMatchesError(fileLines, trimMatches.map(m => m.startLineIdx + 1)) }
    }
    const updated = [...fileLines]
    for (let i = trimMatches.length - 1; i >= 0; i--) {
      const m = trimMatches[i]
      updated.splice(m.startLineIdx, m.endLineIdx - m.startLineIdx + 1, ...newLines)
    }
    return { ok: true, content: updated.join('\n'), replacements: trimMatches.length, strategy: 'trim_trailing' }
  }

  // Stage 3: Indentation-flexible (dedent/reindent)
  const dedentMatches = findLineMatches(fileLines, needleLines, 'dedent')
  if (dedentMatches.length > 0) {
    if (dedentMatches.length > 1 && !replaceAll) {
      return { ok: false, error: formatLineMatchesError(fileLines, dedentMatches.map(m => m.startLineIdx + 1)) }
    }
    const oldIndent = commonIndent(needleLines)
    const strippedNew = stripIndent(newLines, oldIndent)
    const updated = [...fileLines]
    for (let i = dedentMatches.length - 1; i >= 0; i--) {
      const m = dedentMatches[i]
      const reindented = applyIndent(strippedNew, m.baseIndent)
      updated.splice(m.startLineIdx, m.endLineIdx - m.startLineIdx + 1, ...reindented)
    }
    return { ok: true, content: updated.join('\n'), replacements: dedentMatches.length, strategy: 'dedent' }
  }

  // Stage 4: Normalized trimmed lines (only when uniquely matched across the whole file)
  const normMatches = findLineMatches(fileLines, needleLines, 'normalized_trimmed')
  if (normMatches.length === 1) {
    const m = normMatches[0]
    const oldIndent = commonIndent(needleLines)
    const strippedNew = stripIndent(newLines, oldIndent)
    const reindented = applyIndent(strippedNew, m.baseIndent)
    const updated = [...fileLines]
    updated.splice(m.startLineIdx, m.endLineIdx - m.startLineIdx + 1, ...reindented)
    return { ok: true, content: updated.join('\n'), replacements: 1, strategy: 'normalized_trimmed' }
  }
  if (normMatches.length > 1) {
    return { ok: false, error: formatLineMatchesError(fileLines, normMatches.map(m => m.startLineIdx + 1)) }
  }

  const hasAnchorPrefix = needleLines.some(l => HASH_LINE_PREFIX_RE.test(l))
  const closestHint = findClosestWindowHint(fileLines, needleLines)
  const notes = [
    hasAnchorPrefix
      ? "Уберите префиксы 'НОМЕР#ХЭШ|' из read_file (либо используйте anchor_edits)."
      : 'Убедитесь, что фрагмент скопирован без изменений.',
    closestHint
  ].filter(Boolean)

  return {
    ok: false,
    error: `Ошибка: фрагмент old_string не найден в файле. ${notes.join('\n')}`
  }
}

export function applyStringEdits(
  content: string,
  edits: readonly StringEditInput[]
): { ok: true; content: string; replacements: number; strategies: FuzzyStrategy[] } | { ok: false; error: string } {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: 'Ошибка: необходимо передать непустой список правок.' }
  }

  let current = content.replace(/\r\n/g, '\n')
  let totalReplacements = 0
  const strategies: FuzzyStrategy[] = []

  for (let i = 0; i < edits.length; i++) {
    const res = applySingleEdit(current, edits[i])
    if (!res.ok) {
      return edits.length > 1
        ? { ok: false, error: `Ошибка на правке #${i + 1} (атомарный откат, файл не изменён): ${res.error.replace(/^Ошибка:\s*/i, '')}` }
        : res
    }
    current = res.content
    totalReplacements += res.replacements
    strategies.push(res.strategy)
  }

  return { ok: true, content: current, replacements: totalReplacements, strategies }
}
