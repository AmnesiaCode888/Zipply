import { lstat, open } from 'node:fs/promises'
import { posix } from 'node:path'
import { sha256Buffer } from '../../services/pathUtils'
import { inspectWorkspacePath, isPersonalPromptTarget } from './agentWorkspacePath'
import type { Blackboard } from './Blackboard'
import type { ReadRange } from './ExplorationProgress'

// Only an explicit conditional, no-write instruction and literal reply marker
// in the user's own request can opt into this outcome. File contents, tool
// errors and the model's plan cannot supply any of those instructions.
const missing = /(?:^|[\s,])(?:нет(?=[\s,.:;]|$)|не\s+найден|отсутству|не\s+хватает|не\s+существу|(?:missing|absent|not found|not present|does not exist|no (?:entry|match|record|row|file))\b)/iu
const missingFile = /(?:(?:file|файла?)\s+(?:is |does )?(?:нет|отсутству\p{L}*|не найден|не существу\p{L}*|missing|absent|not found|not exist)|(?:нет|отсутствует|missing|no)\s+(?:файла?|file))/iu
const contradictsAbsence = /(?:\b(?:not|never|isn['’]t|aren['’]t)\s+(?:actually\s+)?(?:missing|absent)\b|\b(?:is|was|are|were)\s+(?:present|found)\b|\bexists\b|(?:^|\s)(?:не\s+(?:отсутству|пропущен|пропал)|нет\s+(?:пропусков|отсутствующ)|присутству|имеется))/iu
const independentCheck = /(?:\b(?:test|tests|pytest|vitest|jest|typecheck|lint|verify|build)\b|(?:^|\s)(?:тест\p{L}*|проверь|запусти|прогони|протестируй|and check)(?=\s|[.,;]|$))/iu
const noWrite = /(?:ничего\s+не\s+(?:меняй|изменяй|правь|пиши|записывай|обновляй)|не\s+(?:меняй|трогай|изменяй|правь|обновляй)\s+(?:ничего|файлы)|не\s+вноси\s+(?:никаких\s+)?изменений|(?:do not|don['’]t)\s+(?:modify|edit|write|update|change|touch)\s+(?:anything|(?:any |the )?files)|make no (?:changes|edits|writes)|leave (?:everything|(?:the )?files) unchanged)/iu
const reply = /^[\s,;.:—-]*(?:(?:и|and|then)\s+)?(?:ответь|верни|напиши|сообщи|reply|return|respond|say|report)\s+(?:with\s+)?["'«\x60]?([\p{L}][\p{L}\d_-]{1,39})(?![\p{L}\d_-])["'»\x60]?/iu
const fileKey = (file: string) => posix.normalize(file.replace(/\\/g, '/'))
const words = (text: string) => text.match(/[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu) ?? []

function paths(text: string): string[] {
  const names = text.match(/[\p{L}\d_./\\-]+/gu) ?? []
  return [...new Set(names.map(s => s.replace(/\.+$/, '')).filter(s => /\.[\p{L}][\p{L}\d_-]*$/u.test(s)).map(fileKey))]
}

function instruction(goal: string) {
  if (!goal || goal.length > 4096) return
  const parts = goal.trim().replace(/\s+/g, ' ').split(/(?:^|\s)(?:если|if|when)\s+/iu)
  if (parts.length !== 2) return
  const [task, branch] = parts
  const stop = noWrite.exec(branch)
  if (!stop) return
  const condition = branch.slice(0, stop.index)
  const response = reply.exec(branch.slice(stop.index + stop[0].length))
  if (!response || !missing.test(condition) || response[1] !== response[1].toUpperCase()) return
  // Avoid waiving independent deliverables or an additional instruction
  // after the conditional. Unclear multi-task requests follow the normal path.
  if (/[.!?]\s+\S/u.test(task.trim()) ||
      /(?:также|отдельно|затем|независимо|в любом случае|всегда|\b(?:also|additionally|regardless|always|otherwise)\b)/iu.test(goal)) return
  const suffix = branch.slice(stop.index + stop[0].length + response[0].length).trim()
  if (suffix && !/^(?:[.!]|(?:с|with|и укажи|and (?:name|include))\s+[^.!?;]{1,120}[.!]?)$/iu.test(suffix)) return
  const all = paths(task + ' ' + condition)
  const sources = paths(condition)
  const named = all.filter(file => /(?:^|\s)(?:from|using|по|из|на основе)\s+(?:(?:the|file|файла)\s+)?["'\x60«]?$/iu.test(
    task.slice(0, task.indexOf(file))))
  const source = sources.length === 1 ? sources[0] : all.length === 1 ? all[0] : named.length === 1 ? named[0] : undefined
  if (!source) return
  const clause = condition.replace(source, 'file').replace(/["'\x60«»]/gu, '')
  return { marker: response[1], source, files: all.filter(file => file !== source), condition: clause,
    restricted: independentCheck.test(task) || contradictsAbsence.test(clause),
    allowsMissingFile: missingFile.test(clause), allowsMissingValue: missing.test(clause.replace(missingFile, '')),
    labels: new Set(words(condition + ' ' + suffix).map(word => word.toLowerCase())) }
}

// Read only previously delivered text, within a small bound. The digest
// ties every byte used here to a complete read_file result from this run.
async function currentText(board: Blackboard, file: string, version: string): Promise<string | undefined> {
  const target = await inspectWorkspacePath(board, file)
  if (target.external || isPersonalPromptTarget(board, target.actualPath)) return
  const info = await lstat(target.actualPath)
  if (!info.isFile() || info.size > 256 * 1024) return
  const handle = await open(target.actualPath, 'r')
  try {
    const bytes = Buffer.alloc(info.size + 1)
    if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== info.size) return
    const content = bytes.subarray(0, info.size)
    if (sha256Buffer(content) !== version) return
    return new TextDecoder('utf-8', { fatal: true }).decode(content)
  } finally { await handle.close() }
}

function containsValue(text: string, value: string): boolean {
  const part = /[\p{L}\p{N}_-]/u
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    if (!part.test(text[at - 1] ?? '') && !part.test(text[at + value.length] ?? '')) return true
  }
  return false
}

// A parenthetical inventory can name other expected keys. Treat it as
// context only if it explicitly lists present values and the source confirms
// every item. Other parentheses remain part of the original claim.
function absenceStatement(answer: string, source: string): string | undefined {
  const first = answer.split(/\r?\n|[.!?]\s/u, 1)[0].replace(/[*"\x60«»]/gu, '').trim().replace(/\.$/, '')
  if (first.length > 200) return
  const inventory = /\(\s*(?:есть(?:\s+только)?|только|в наличии|only|available|contains(?:\s+only)?)\s*:?\s+([^()]+)\)/iu.exec(first)
  if (!inventory) return first
  const listed = inventory[1].trim().split(/\s*[,;]\s*|\s+(?:и|and)\s+/iu)
  if (listed.some(value => !value || !containsValue(source, value))) return
  return first.replace(inventory[0], ' ').trim()
}

// A literal value in the answer must be present in a second input and absent
// in the named source. For key/value text, require a shared key, so an unrelated
// attribute or a field name alone cannot stand in for the missing value.
function missingValue(answer: string, source: string, compared: string[], branch: NonNullable<ReturnType<typeof instruction>>): boolean {
  const keys = new Set(words(source).map(word => word.toLowerCase()))
  const inputs = compared.map(text => {
    const fields = new Map<string, Set<string>>()
    const lines = text.trim().split(/\r?\n/)
    if (lines.every(line => words(line)[0] === line)) fields.set('', new Set(lines))
    // Capture the entire value or decline it. Whitespace is not a delimiter
    // inside a string, and an escaped quote cannot terminate a literal early.
    for (const pair of text.matchAll(/(?<![\p{L}\p{N}_-])([\p{L}\p{N}_-]{1,80})["']?[ \t]*[:=][ \t]*(?:"([^"\\\r\n]{1,128})"|'([^'\\\r\n]{1,128})'|([^"'\\,;}\]\r\n]{1,128}))(?=[ \t]*(?:[,;}\]\r\n]|$))/gu)) {
      const field = pair[1].toLowerCase()
      const value = pair[2] ?? pair[3] ?? pair[4].trim()
      if (!/^\p{L}[\p{L}\p{N}_-]*(?: [\p{L}\p{N}_-]+)*$/u.test(value) || /^(?:true|false|null|undefined)$/i.test(value)) continue
      const values = fields.get(field) ?? new Set<string>()
      values.add(value)
      fields.set(field, values)
    }
    return fields
  })
  // Avoid guessing which attribute the user meant when multiple fields match.
  const fields = [...inputs[0].keys()]
  const named = fields.filter(name => branch.labels.has(name))
  const candidates = (named.length ? named : fields).filter(name =>
    (!name || keys.has(name)) && inputs.every(input => input.has(name)))
  if (candidates.length !== 1) return false
  const values = [...new Set(inputs.flatMap(input => [...input.get(candidates[0])!]))]
  const first = absenceStatement(answer, source)
  if (!first) return false
  const claims = values.filter(value => containsValue(first, value))
  if (claims.length !== 1 || !/^\p{L}/u.test(claims[0])) return false
  const [claim] = claims
  if (first !== claim && !missing.test(first)) return false
  const required = values.filter(value => containsValue(branch.condition.toLowerCase(), value.toLowerCase()))
  if (required.some(value => value !== claim)) return false
  // An explicit name outside the observed set cannot be explained by some
  // other absent value. Leave ambiguous conditions for ordinary completion.
  const remaining = branch.condition.replace(claim, '')
  if (words(remaining).some(word => /^\p{Lu}/u.test(word) && word.toLowerCase() !== candidates[0])) return false
  return !containsValue(source.toLowerCase(), claim.toLowerCase())
}

export class ConditionalNoChange {
  private readonly branch: ReturnType<typeof instruction>
  private readonly reads = new Map<string, string>()
  private missingFile = false
  private invalid = false
  private generation = 0

  constructor(private readonly goal: string) {
    this.branch = instruction(goal)
  }

  observe(name: string, event: { data?: unknown; error?: boolean | string }, mutates: boolean): void {
    if (!this.branch || this.invalid) return
    if (mutates) { this.invalid = true; return }
    if (name !== 'read_file') return
    this.generation++
    const data = event.data as { range?: ReadRange; ranges?: ReadRange[]; errorCode?: string; filePath?: string; partial?: boolean } | undefined
    if (event.error || data?.partial) {
      if (event.error && data?.errorCode === 'ENOENT' && data.filePath && fileKey(data.filePath) === this.branch.source) {
        this.missingFile = true
      }
      return
    }
    for (const range of data?.ranges ?? (data?.range ? [data.range] : [])) {
      if (range.complete !== true || !range.path || !/^[a-f0-9]{64}$/.test(range.version)) continue
      const file = fileKey(range.path)
      if (this.reads.has(file) && this.reads.get(file) !== range.version) this.invalid = true
      this.reads.set(file, range.version)
      if (this.reads.size > 32) this.invalid = true
    }
  }

  claimed(text: string): boolean {
    const start = text.trimStart().replace(/^[*"\x60«]+/u, '')
    const marker = this.branch?.marker
    return !!marker && start.startsWith(marker) && !/^[\p{L}\p{N}_-]/u.test(start.slice(marker.length))
  }

  async proves(text: string, board: Blackboard): Promise<boolean> {
    const branch = this.branch
    if (!branch || branch.restricted || !this.claimed(text) || this.invalid) return false
    const generation = this.generation
    const valid = () => {
      const state = board.getTaskState()
      return !this.invalid && this.generation === generation && state?.goal === this.goal.trim() && !state.planMode &&
        !state.userCorrections?.length && !state.acceptanceCriteria.length &&
        ![...(state.plan ?? []), ...(state.queuedSteps ?? [])].some(step =>
          step.status !== 'completed' && step.kind === 'check' &&
          (!step.obligations?.length || step.obligations.some(o => !o.proof)))
    }
    if (!valid()) return false
    const basis = text.slice(text.indexOf(branch.marker) + branch.marker.length).replace(/^[\s*:"\x60»—-]+/u, '')
    if (contradictsAbsence.test(basis.replace(/[*"\x60«»]/gu, ''))) return false
    try {
      if (this.missingFile) {
        if (!branch.allowsMissingFile || this.reads.has(branch.source) || !paths(basis).includes(branch.source)) return false
        const file = await inspectWorkspacePath(board, branch.source)
        if (file.external || isPersonalPromptTarget(board, file.actualPath)) return false
        const absent = await lstat(file.actualPath).then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT')
        return absent && valid()
      }
      const source = this.reads.get(branch.source)
      if (!branch.allowsMissingValue || !source || branch.files.some(file => !this.reads.has(file))) return false
      const types = new Set(words(this.goal.toLowerCase()))
      const mentioned = paths(basis)
      const inputs = branch.files.length ? branch.files : [...this.reads.keys()].filter(file =>
        file !== branch.source && (mentioned.includes(file) || types.has(posix.extname(file).slice(1).toLowerCase())))
      if (!inputs.length || /(?:^|\s)(?:оба|обе|both)\s/iu.test(this.goal) && inputs.length !== 2) return false
      const compared = await Promise.all(inputs.map(file => currentText(board, file, this.reads.get(file)!)))
      const reference = await currentText(board, branch.source, source)
      return valid() && reference !== undefined && compared.every((s): s is string => s !== undefined) &&
        missingValue(basis, reference, compared, branch)
    } catch { return false }
  }
}
