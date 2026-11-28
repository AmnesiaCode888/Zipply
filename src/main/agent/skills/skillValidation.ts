import { isMap, parseDocument } from 'yaml'

export const SKILL_FILENAME = 'SKILL.md'
export const MAX_SKILL_BYTES = 512 * 1024
export const MAX_SUPPORT_FILE_BYTES = 2 * 1024 * 1024
export const MAX_SUPPORT_PATH_LENGTH = 1024
export const MAX_SUPPORT_FILES = 128
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const FRONTMATTER_DELIMITER = /^---[ \t]*\r?$/
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const SUPPORTED_TOOL_REF = /^(?:core:[a-zA-Z0-9_-]{1,128}|plugin:[a-zA-Z0-9_-]{1,64}\/[a-zA-Z0-9_-]{1,128}|mcp:[a-zA-Z0-9_-]{1,64}\/[a-zA-Z0-9_-]{1,128})$/

export interface ParsedSkillFrontmatter {
  name: string
  description: string
  disableModelInvocation: boolean
  userInvocable: boolean
  metadata: Record<string, unknown>
  bodyStart: number
  body: string
}

export interface ParseSkillFrontmatterOptions {
  strictName?: boolean
  maxNameLength?: number
  maxDescriptionLength?: number
  requireNonEmptyBody?: boolean
}

function validationError(code: 'INVALID_SKILL_METADATA' | 'INVALID_SKILL_PATH', message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** Parses and validates YAML frontmatter from SKILL.md bytes or text. */
export function parseSkillFrontmatter(
  bytesOrText: Buffer | string,
  options?: ParseSkillFrontmatterOptions
): ParsedSkillFrontmatter {
  const bytes = typeof bytesOrText === 'string' ? Buffer.from(bytesOrText, 'utf8') : bytesOrText
  const firstLineEnd = bytes.indexOf(10)
  if (firstLineEnd === -1 || !FRONTMATTER_DELIMITER.test(bytes.toString('utf8', 0, firstLineEnd).replace(/^\uFEFF/, ''))) {
    throw validationError('INVALID_SKILL_METADATA', 'SKILL.md must begin with YAML frontmatter.')
  }

  const maxNameLength = options?.maxNameLength ?? 120
  const maxDescriptionLength = options?.maxDescriptionLength ?? 2000
  const strictName = options?.strictName === true
  const metadataStart = firstLineEnd + 1

  for (let lineStart = metadataStart; lineStart < bytes.length;) {
    const newline = bytes.indexOf(10, lineStart)
    const lineEnd = newline === -1 ? bytes.length : newline
    if (bytes[lineStart] === 45 && FRONTMATTER_DELIMITER.test(bytes.toString('utf8', lineStart, lineEnd))) {
      const document = parseDocument(bytes.toString('utf8', metadataStart, lineStart), { uniqueKeys: true })
      if (document.errors.length || document.warnings.length || !isMap(document.contents)) {
        throw validationError('INVALID_SKILL_METADATA', 'SKILL.md frontmatter must be a valid YAML mapping.')
      }

      let fields: Record<string, unknown>
      try {
        fields = document.toJS({ maxAliasCount: 0 }) as Record<string, unknown>
      } catch {
        throw validationError('INVALID_SKILL_METADATA', 'SKILL.md frontmatter must be a valid YAML mapping.')
      }

      const {
        name,
        description,
        'disable-model-invocation': disableModelInvocation = false,
        'user-invocable': userInvocable = true,
        ...metadata
      } = fields

      const trimmedName = typeof name === 'string' ? name.trim() : ''
      const trimmedDescription = typeof description === 'string' ? description.trim() : ''
      if (
        typeof name !== 'string' ||
        !trimmedName ||
        trimmedName.length > maxNameLength ||
        /[\u0000-\u001f\u007f]/.test(name) ||
        (strictName && !SKILL_NAME_PATTERN.test(trimmedName)) ||
        typeof description !== 'string' ||
        !trimmedDescription ||
        trimmedDescription.length > maxDescriptionLength ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(description) ||
        typeof disableModelInvocation !== 'boolean' ||
        typeof userInvocable !== 'boolean'
      ) {
        throw validationError(
          'INVALID_SKILL_METADATA',
          `SKILL.md requires a ${strictName ? 'kebab-case ' : ''}name (up to ${maxNameLength} characters), description (up to ${maxDescriptionLength} characters) and valid invocation flags.`
        )
      }

      const bodyStart = newline === -1 ? bytes.length : newline + 1
      const body = bytes.toString('utf8', bodyStart)
      if (options?.requireNonEmptyBody && !body.trim()) {
        throw validationError('INVALID_SKILL_METADATA', 'SKILL.md frontmatter must be followed by a non-empty instruction body.')
      }

      return {
        name: trimmedName,
        description: trimmedDescription,
        disableModelInvocation,
        userInvocable,
        metadata,
        bodyStart,
        body
      }
    }
    lineStart = lineEnd + 1
  }

  throw validationError('INVALID_SKILL_METADATA', 'SKILL.md frontmatter is missing its closing delimiter.')
}

/** Validates a forward-slash relative path within a skill directory/package and returns its segments. */
export function validateRelativeSkillPath(
  relativePath: string,
  options?: { forbidRootSkillMd?: boolean }
): string[] {
  if (
    typeof relativePath !== 'string' ||
    !relativePath ||
    relativePath.length > MAX_SUPPORT_PATH_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(relativePath) ||
    relativePath.includes('\\') ||
    relativePath.startsWith('/') ||
    /^[a-zA-Z]:/.test(relativePath)
  ) {
    throw validationError('INVALID_SKILL_PATH', 'Supporting file path must be relative to the skill directory.')
  }

  const segments = relativePath.split('/')
  if (
    segments.some(
      segment =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        /[:*?"<>|]/.test(segment) ||
        /[. ]$/.test(segment) ||
        segment.length > 255 ||
        RESERVED_WINDOWS_NAME.test(segment)
    )
  ) {
    throw validationError('INVALID_SKILL_PATH', 'Supporting file path contains an unsafe segment.')
  }

  if (options?.forbidRootSkillMd && segments.length === 1 && segments[0] === SKILL_FILENAME) {
    throw validationError('INVALID_SKILL_PATH', 'Use loadBody to read SKILL.md.')
  }

  return segments
}

/** Normalizes a skill name into a lowercase ASCII kebab-case slug. */
export function normalizeSkillSlugName(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** Extracts bounded, validated tool references from skill frontmatter metadata. */
export function parseSkillToolRefs(metadata: Record<string, unknown>): string[] {
  const value = metadata.zipply_tools
  if (typeof value !== 'string') return []
  return [...new Set(value.split(/\s+/).filter(reference => SUPPORTED_TOOL_REF.test(reference)))].slice(0, 24)
}
