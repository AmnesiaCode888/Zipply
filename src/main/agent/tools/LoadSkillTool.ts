import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { parse } from 'yaml'
import type { Blackboard } from '../core/Blackboard'
import { resolveWorkspacePath } from '../core/agentWorkspacePath'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import { parseToolArgs } from './fs/fsShared'

const PAGE = 12000
type Skill = { name: string; file: string; scope: string }

async function discover(board: Blackboard): Promise<Skill[]> {
  const { workspaceRoot } = resolveWorkspacePath(board, '.')
  const personal = board.getArtifact<string>('userPromptCanonicalPath')
  const roots = [
    { scope: 'project', root: workspaceRoot }, { scope: 'user', root: os.homedir() }
  ].flatMap(({ scope, root }) => ['.agents', '.claude'].map(dir => ({ scope, dir: path.join(root, dir, 'skills') })))
  if (personal) roots.push({ scope: 'profile', dir: path.join(path.dirname(personal), 'skills') })
  const skills = new Map<string, Skill>()
  for (const { scope, dir } of roots) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || skills.has(entry.name)) continue
      const file = path.join(dir, entry.name, 'SKILL.md')
      const stat = await fs.lstat(file).catch(() => null)
      if (stat?.isFile()) skills.set(entry.name, { name: entry.name, file, scope })
    }
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name))
}

async function describe(skill: Skill): Promise<string> {
  const handle = await fs.open(skill.file, 'r')
  try {
    const buffer = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(buffer)
    const header = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(buffer.toString('utf8', 0, bytesRead))
    const description = header ? parse(header[1])?.description : ''
    return typeof description === 'string' ? description.replace(/\s+/g, ' ').slice(0, 180) : ''
  } finally { await handle.close() }
}

export class LoadSkillTool extends ToolBase {
  get name() { return 'load_skill' }
  get description() { return 'List local skills or load SKILL.md by directory name. Project wins.' }
  get parameters(): Record<string, ToolParameterDef> {
    return { name: { type: 'string', description: 'Omit to list.' }, offset: { type: 'integer', minimum: 0 } }
  }
  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'meta', mutates: false, parallelSafe: true, cacheable: false }
  }
  getDisplayInfo(a: Record<string, unknown>) {
    return a.name ? { label: 'Загружаю навык', targetName: String(a.name) } : { label: 'Смотрю навыки' }
  }
  async execute(raw: string, board: Blackboard, signal?: AbortSignal): Promise<ToolResult> {
    const args = parseToolArgs(raw)
    if (!args || (args.name !== undefined && (typeof args.name !== 'string' || !args.name.trim())) ||
        (args.offset !== undefined && (!Number.isInteger(args.offset) || Number(args.offset) < 0))) {
      return { error: true, formattedContent: 'Укажите имя навыка или вызовите без name для списка. offset начинается с 0.' }
    }
    const offset = Number(args.offset ?? 0)
    const skills = await discover(board)
    signal?.throwIfAborted()
    let content: string, next: number | undefined
    if (typeof args.name === 'string') {
      const name = args.name.trim()
      const skill = skills.find(s => s.name === name)
      if (!skill) return { error: true, formattedContent: 'Навык не найден. Вызовите load_skill без name для списка.' }
      const body = await fs.readFile(skill.file, { encoding: 'utf8', signal })
      if (offset >= body.length) return { error: true, formattedContent: 'Нет текста по указанному offset.' }
      content = skill.file + '\n' + body.slice(offset, offset + PAGE)
      if (offset + PAGE < body.length) next = offset + PAGE
    } else {
      const page = skills.slice(offset, offset + 30)
      const rows = await Promise.all(page.map(async s => s.name + ' [' + s.scope + '] ' + await describe(s).catch(() => '')))
      content = rows.join('\n') || 'На этой странице нет локальных навыков.'
      if (offset + page.length < skills.length) next = offset + page.length
    }
    return { success: true, noTruncate: true, formattedContent: content + (next ? '\n[Продолжение: offset=' + next + ']' : ''),
      data: { toolIcon: 'plugins', ...(next ? { truncated: true, nextOffset: next } : {}) } }
  }
}
