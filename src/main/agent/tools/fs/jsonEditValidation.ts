import type { ToolResult } from '../../core/ToolBase'
import type { PostEditDiagnosticsResult } from './fsShared'

// JSON.parse sometimes reports a source excerpt instead of an offset. Locate
// the first bad token without echoing that excerpt. The same small grammar lets
// JSONC accept comments and trailing commas without changing strings or offsets.
function syntaxOffset(text: string, jsonc: boolean): number | undefined {
  const scalar = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
  const trivia = jsonc ? /[ \t\r\n]+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//y : /[ \t\r\n]+/y
  type Expected = 'key' | 'value' | 'key?' | 'value?' | ':' | ']' | '}'
  const stack: Expected[] = ['value']
  for (let i = 0; i < text.length;) {
    trivia.lastIndex = i
    if (trivia.test(text)) {
      i = trivia.lastIndex
      continue
    }
    const expected = stack.pop()
    if (!expected) return i
    const c = text[i]
    if (expected === '}' || expected === ']') {
      if (c === ',') stack.push(expected, expected === '}' ? (jsonc ? 'key?' : 'key') : (jsonc ? 'value?' : 'value'))
      else if (c !== expected) return i
    } else if (expected === ':') {
      if (c !== ':') return i
      stack.push('value')
    } else if ((expected === 'key?' && c === '}') || (expected === 'value?' && c === ']')) {
      stack.pop()
    } else {
      if (expected === 'key' || expected === 'key?') {
        if (c !== '"') return i
        stack.push(':')
      }
      if (c === '{') stack.push('}', 'key?')
      else if (c === '[') stack.push(']', 'value?')
      else if (c === '"') {
        // A regexp with repeated alternatives can overflow on long strings.
        for (i++; i < text.length && text[i] !== '"'; i++) {
          if (text.charCodeAt(i) < 32) return i
          if (text[i] !== '\\') continue
          if (text[++i] === 'u') {
            for (let n = 0; n < 4; n++) if (!/^[\da-fA-F]$/.test(text[++i])) return i
          } else if (!'"\\/bfnrt'.includes(text[i])) return i
        }
        if (i === text.length) return i
      } else {
        scalar.lastIndex = i
        if (!scalar.test(text)) return i
        i = scalar.lastIndex
        continue
      }
    }
    i++
  }
  return stack.length ? text.length : undefined
}

function invalidAt(text: string, jsonc: boolean): number | undefined {
  try {
    JSON.parse(text)
    return
  } catch (error) {
    if (jsonc) return syntaxOffset(text, true)
    const match = error instanceof Error && /at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message)
    return match ? Number(match[1]) : syntaxOffset(text, false) ?? text.length
  }
}

interface JsonValidation {
  error?: ToolResult
  diagnostics: PostEditDiagnosticsResult | null
}

/** Validate the final bytes after all replacements and EOL/BOM preservation. */
export function validateJsonEdit(file: string, before: string, output: Buffer): JsonValidation | undefined {
  if (!/\.jsonc?$/i.test(file)) return
  const path = file.replace(/\\/g, '/')
  const jsonc = /\.jsonc$|(?:^|\/)(?:[tj]sconfig(?:[.-][^/]+)?|\.devcontainer|\.vscode\/[^/]+|\.devcontainer\/devcontainer)\.json$/i.test(path)
  const text = new TextDecoder().decode(output)
  const position = invalidAt(text, jsonc)
  if (position === undefined) return { diagnostics: null }
  let line = 1, column = 1
  for (let i = 0; i < position; i++) {
    if (text[i] === '\r' || text[i] === '\n') {
      if (text[i] === '\r' && text[i + 1] === '\n') i++
      line++
      column = 1
    } else column++
  }
  const format = jsonc ? 'JSONC' : 'JSON'
  // Keep intentionally invalid fixtures and incremental repairs editable.
  // An empty placeholder, like a new file, must receive a valid document.
  if (before.trim() && invalidAt(before, jsonc) !== undefined) {
    const message = 'В исходном файле уже была ошибка ' + format + '. После правки синтаксис всё ещё неверен.'
    return { diagnostics: { items: [{ line, column, category: 'Warning', message }], count: 1, truncated: false } }
  }
  const hint = text.startsWith('\\n', position) || text.startsWith('\\r\\n', position)
    ? 'Удалите буквальную запись переноса строки или замените её на настоящий перенос.'
    : 'Исправьте синтаксис и повторите правку.'
  return { diagnostics: null, error: {
    error: true,
    formattedContent: 'Некорректный ' + format + '. Строка ' + line + ', столбец ' + column +
      ' (смещение ' + position + '). Файл не изменён. ' + hint,
    data: { errorCode: 'invalid_json', position, line, column }
  } }
}
