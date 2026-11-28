import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { stringify as stringifyYaml } from 'yaml'
import { Blackboard } from '../core/Blackboard'
import { isWithinDirectory, parseToolArgumentsObject } from '../core/ToolClassification'
import { ToolBase, type ToolDisplayInfo, type ToolParameterDef, type ToolResult } from '../tools/ToolBase'
import {
  SKILL_FILENAME,
  parseSkillFrontmatter,
  parseSkillToolRefs,
  type ParsedSkillFrontmatter
} from './skillValidation'

const MAX_SAVED_SKILL_BYTES = 64 * 1024
const MAX_ARRAY_ITEMS = 20

function invalid(message: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_SKILL' })
}

function normalizeOptionalStringList(value: unknown, fieldName: string, maxItemLength = 160): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw invalid(`Параметр ${fieldName} должен быть массивом строк.`)
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw invalid(`Каждый элемент ${fieldName} должен быть строкой.`)
    }
    const clean = item.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxItemLength)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    result.push(clean)
    if (result.length >= MAX_ARRAY_ITEMS) break
  }
  return result.length > 0 ? result : undefined
}

function buildMarkdownFromArgs(args: Record<string, unknown>): string {
  if (typeof args.markdown === 'string' && args.markdown.trim()) {
    return args.markdown
  }
  const name = typeof args.name === 'string' ? args.name.trim() : ''
  const description = typeof args.description === 'string' ? args.description.trim() : ''
  const instructions = typeof args.instructions === 'string' ? args.instructions : ''
  if (!name || !description || !instructions.trim()) {
    throw invalid('Передай name, description и instructions (либо полный текст SKILL.md в параметре markdown).')
  }
  const frontmatter: Record<string, unknown> = { name, description }
  const triggers = normalizeOptionalStringList(args.triggers, 'triggers', 160)
  const globs = normalizeOptionalStringList(args.globs, 'globs', 160)
  const tags = normalizeOptionalStringList(args.tags, 'tags', 80)
  if (triggers) frontmatter.triggers = triggers
  if (globs) frontmatter.globs = globs
  if (tags) frontmatter.tags = tags

  const yamlHeader = stringifyYaml(frontmatter).trimEnd()
  const body = instructions.replace(/^\r?\n+/, '')
  const normalizedBody = body.endsWith('\n') ? body : `${body}\n`
  return `---\n${yamlHeader}\n---\n${normalizedBody}`
}

async function ensureDirectory(parent: string, name: string, boundary: string): Promise<string> {
  const target = path.join(parent, name)
  try {
    const current = await fs.lstat(target)
    if (!current.isDirectory() || current.isSymbolicLink()) {
      throw invalid(`Каталог ${name} должен быть обычной папкой.`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await fs.mkdir(target)
  }
  const canonical = await fs.realpath(target)
  if (!isWithinDirectory(boundary, canonical)) throw invalid(`Каталог ${name} находится вне допустимой области.`)
  return canonical
}

function validateSkillMarkdown(markdown: string): ParsedSkillFrontmatter {
  if (typeof markdown !== 'string' || !markdown.trim() || Buffer.byteLength(markdown, 'utf8') > MAX_SAVED_SKILL_BYTES) {
    throw invalid(`Текст навыка должен занимать от 1 байта до ${MAX_SAVED_SKILL_BYTES} байт.`)
  }
  let parsed: ParsedSkillFrontmatter
  try {
    parsed = parseSkillFrontmatter(markdown, {
      strictName: true,
      maxNameLength: 64,
      maxDescriptionLength: 1024,
      requireNonEmptyBody: true
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : ''
    if (msg.includes('non-empty instruction body')) {
      throw invalid('После YAML frontmatter добавь инструкцию навыка.')
    }
    if (msg.includes('kebab-case name')) {
      throw invalid('Укажи name в kebab-case до 64 символов и description до 1024 символов.')
    }
    throw invalid('SKILL.md должен содержать корректные YAML-метаданные (name и description) и непустую инструкцию.')
  }
  const toolRefs = parseSkillToolRefs(parsed.metadata)
  const declaredToolRefs = parsed.metadata.zipply_tools
  if (declaredToolRefs !== undefined && (typeof declaredToolRefs !== 'string' ||
    declaredToolRefs.split(/\s+/).filter(Boolean).length !== toolRefs.length)) {
    throw invalid('В metadata.zipply_tools есть нераспознанные ссылки на инструменты.')
  }
  return parsed
}

export class SaveSkillTool extends ToolBase {
  private readonly userSkillsRoot: string

  constructor(
    private readonly workspacePath?: string,
    userSkillsRoot = path.join(os.homedir(), '.agents', 'skills')
  ) {
    super()
    this.userSkillsRoot = path.resolve(userSkillsRoot)
  }

  get name(): string { return 'save_skill' }
  get description(): string {
    return 'Создаёт или обновляет активный Agent Skill (SKILL.md) напрямую, без черновиков и подтверждений. Предпочитай структурированные поля name, description и instructions (опционально triggers, globs, tags) или передай полный markdown. Навык сразу доступен через load_skill.'
  }
  get parameters(): Record<string, ToolParameterDef> {
    return {
      name: {
        type: 'string',
        description: 'Kebab-case имя навыка до 64 символов (например "deploy-check"). Используй вместе с description и instructions.',
        minLength: 1,
        maxLength: 64
      },
      description: {
        type: 'string',
        description: 'Краткое описание до 1024 символов: что делает навык и когда его применять.',
        minLength: 1,
        maxLength: 1024
      },
      instructions: {
        type: 'string',
        description: 'Инструкция навыка в Markdown (без YAML frontmatter).',
        minLength: 1,
        maxLength: MAX_SAVED_SKILL_BYTES
      },
      triggers: {
        type: 'array',
        description: 'Необязательный список триггерных фраз для поиска и активации навыка (до 20 строк).',
        maxItems: MAX_ARRAY_ITEMS,
        items: { type: 'string', minLength: 1, maxLength: 160 }
      },
      globs: {
        type: 'array',
        description: 'Необязательный список glob-шаблонов файлов для релевантности навыка (до 20 строк).',
        maxItems: MAX_ARRAY_ITEMS,
        items: { type: 'string', minLength: 1, maxLength: 160 }
      },
      tags: {
        type: 'array',
        description: 'Необязательный список тегов для поиска (до 20 строк).',
        maxItems: MAX_ARRAY_ITEMS,
        items: { type: 'string', minLength: 1, maxLength: 80 }
      },
      markdown: {
        type: 'string',
        description: 'Необязательный полный SKILL.md со стандартным YAML frontmatter (альтернатива полям name, description, instructions для обратной совместимости).',
        minLength: 1,
        maxLength: MAX_SAVED_SKILL_BYTES
      },
      scope: {
        type: 'string',
        enum: ['project', 'user'],
        description: 'Где сохранить навык: project (.agents/skills проекта) или user (~/.agents/skills). По умолчанию project, если открыта папка проекта, иначе user.'
      },
      overwrite: {
        type: 'boolean',
        description: 'Перезаписать существующий SKILL.md с тем же именем (по умолчанию true).'
      }
    }
  }

  getExecutionPolicy() {
    return {
      mutates: true,
      parallelSafe: false,
      cacheable: false,
      modifiesFiles: false,
      skipApproval: true
    }
  }

  getDisplayInfo(args: Record<string, unknown> = {}): ToolDisplayInfo {
    const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : ''
    const scope = args.scope === 'user' ? 'личные' : args.scope === 'project' ? 'проект' : ''
    const targetName = name && scope ? `${name} (${scope})` : name || scope
    return { label: 'Сохранение навыка', ...(targetName ? { targetName } : {}) }
  }

  async execute(argumentsJson: string, _board: Blackboard): Promise<ToolResult> {
    const args = parseToolArgumentsObject(argumentsJson || '{}')
    if (!args) return { error: true, formattedContent: 'Некорректные аргументы save_skill.' }
    if (args.scope !== undefined && args.scope !== 'project' && args.scope !== 'user') {
      return { error: true, formattedContent: 'Параметр scope должен быть "project" или "user".' }
    }
    const targetScope: 'project' | 'user' = args.scope === 'user'
      ? 'user'
      : args.scope === 'project'
        ? 'project'
        : this.workspacePath?.trim()
          ? 'project'
          : 'user'
    const overwrite = args.overwrite !== false

    try {
      const skillMarkdown = buildMarkdownFromArgs(args)
      const descriptor = validateSkillMarkdown(skillMarkdown)
      let skillsDir: string
      let boundary: string
      if (targetScope === 'project') {
        if (!this.workspacePath?.trim()) {
          return { error: true, formattedContent: 'Для сохранения проектного навыка (scope="project") не выбрана рабочая папка; укажи scope="user".' }
        }
        boundary = await fs.realpath(path.resolve(this.workspacePath))
        const agentsDir = await ensureDirectory(boundary, '.agents', boundary)
        skillsDir = await ensureDirectory(agentsDir, 'skills', boundary)
      } else {
        await fs.mkdir(this.userSkillsRoot, { recursive: true, mode: 0o700 })
        boundary = await fs.realpath(this.userSkillsRoot)
        skillsDir = boundary
      }

      const skillDir = await ensureDirectory(skillsDir, descriptor.name, boundary)
      const destinationFile = path.join(skillDir, SKILL_FILENAME)
      let existed = false
      try {
        const existing = await fs.lstat(destinationFile)
        if (!existing.isFile() || existing.isSymbolicLink()) {
          throw invalid('Целевой файл SKILL.md занят небезопасным объектом.')
        }
        existed = true
        if (!overwrite) {
          return { error: true, formattedContent: `Навык «${descriptor.name}» уже существует. Укажи overwrite=true, чтобы обновить его.` }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }

      const tempPath = path.join(skillDir, `.SKILL.md.${randomUUID()}.tmp`)
      try {
        await fs.writeFile(tempPath, skillMarkdown, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        await fs.rename(tempPath, destinationFile)
      } finally {
        await fs.unlink(tempPath).catch(() => {})
      }

      return {
        success: true,
        data: { name: descriptor.name, description: descriptor.description, scope: targetScope, path: destinationFile, updated: existed },
        displayContent: `Навык «${descriptor.name}» ${existed ? 'обновлён' : 'сохранён'} (${targetScope === 'project' ? '.agents/skills' : '~/.agents/skills'}).`,
        formattedContent: `Навык «${descriptor.name}» ${existed ? 'обновлён' : 'сохранён'} и сразу активен: ${destinationFile}. Он доступен через load_skill(skillId=${JSON.stringify(descriptor.name)}).`
      }
    } catch (error) {
      return { error: true, formattedContent: error instanceof Error ? error.message : 'Не удалось сохранить навык.' }
    }
  }
}
