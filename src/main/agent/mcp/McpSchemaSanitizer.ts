import { createHash } from 'crypto'
import type {
  McpRuntimeToolDescriptor,
  McpToolAnnotations
} from '../../services/mcp/McpRuntimeService'

const MAX_QUALIFIED_TOOL_NAME_LEN = 64
const MAX_SCHEMA_DEPTH = 10
const MAX_PROP_DESCRIPTION_LEN = 600

const STRIPPED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$comment',
  '$vocabulary',
  '$anchor',
  '$dynamicRef',
  '$dynamicAnchor',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
  'xml',
  'externalDocs',
  'contentMediaType',
  'contentEncoding',
  '$defs',
  'definitions'
])

function sanitizeSlug(raw: string, fallback: string, maxLen: number): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .replace(/_{3,}/g, '__')
  if (!cleaned) return fallback.slice(0, maxLen)
  return cleaned.slice(0, maxLen)
}

/** Allocates a unique `^[a-zA-Z0-9_-]{1,64}$` qualified tool name for an MCP remote tool. */
export function allocateMcpToolName(
  serverId: string,
  remoteToolName: string,
  usedNames: Set<string>
): string {
  const serverSlug = sanitizeSlug(serverId, 'srv', 22)
  const toolSlug = sanitizeSlug(remoteToolName, 'tool', 34)
  const base = `mcp__${serverSlug}__${toolSlug}`.slice(0, MAX_QUALIFIED_TOOL_NAME_LEN)
  if (!usedNames.has(base)) {
    usedNames.add(base)
    return base
  }

  const hashSuffix = createHash('sha256')
    .update(`${serverId}\0${remoteToolName}`)
    .digest('hex')
    .slice(0, 6)
  const prefixMax = MAX_QUALIFIED_TOOL_NAME_LEN - hashSuffix.length - 1
  let candidate = `${base.slice(0, prefixMax)}_${hashSuffix}`
  let counter = 2
  while (usedNames.has(candidate)) {
    const numTag = `_${counter}`
    candidate = `${base.slice(0, MAX_QUALIFIED_TOOL_NAME_LEN - numTag.length)}${numTag}`
    counter += 1
  }
  usedNames.add(candidate)
  return candidate
}

/** Parses `mcp__<server>__<tool>` identifiers back into readable components. */
export function parseMcpToolQualifiedName(
  name: string
): { serverSlug: string; toolSlug: string } | null {
  if (!name.startsWith('mcp__')) return null
  const rest = name.slice(5)
  const sepIdx = rest.indexOf('__')
  if (sepIdx <= 0) return null
  const serverSlug = rest.slice(0, sepIdx)
  const toolSlug = rest.slice(sepIdx + 2)
  if (!serverSlug || !toolSlug) return null
  return { serverSlug, toolSlug }
}

function resolveLocalRef(
  refValue: string,
  rootDefs: Record<string, unknown>
): Record<string, unknown> | null {
  if (!refValue.startsWith('#/')) return null
  const parts = refValue.slice(2).split('/')
  if (parts.length !== 2) return null
  const [bucket, name] = parts
  if (bucket !== '$defs' && bucket !== 'definitions') return null
  const target = rootDefs[name]
  return target && typeof target === 'object' && !Array.isArray(target)
    ? (target as Record<string, unknown>)
    : null
}

function sanitizeSchemaNode(
  node: unknown,
  rootDefs: Record<string, unknown>,
  depth: number,
  seenRefs: Set<string>
): Record<string, unknown> {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return { type: 'object', properties: {} }
  }
  if (depth > MAX_SCHEMA_DEPTH) {
    return { type: 'string' }
  }

  const raw = node as Record<string, unknown>
  if (typeof raw.$ref === 'string') {
    if (seenRefs.has(raw.$ref)) {
      return { type: 'object', properties: {} }
    }
    const target = resolveLocalRef(raw.$ref, rootDefs)
    if (target) {
      const nextRefs = new Set(seenRefs)
      nextRefs.add(raw.$ref)
      const resolved = sanitizeSchemaNode(target, rootDefs, depth + 1, nextRefs)
      if (typeof raw.description === 'string' && raw.description.trim() && !resolved.description) {
        resolved.description = raw.description.trim().slice(0, MAX_PROP_DESCRIPTION_LEN)
      }
      return resolved
    }
  }

  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (STRIPPED_SCHEMA_KEYS.has(key) || key === '$ref' || value === undefined) continue

    if (key === 'description' && typeof value === 'string') {
      const cleaned = value.trim()
      if (cleaned) {
        out.description = cleaned.length > MAX_PROP_DESCRIPTION_LEN
          ? `${cleaned.slice(0, MAX_PROP_DESCRIPTION_LEN - 1)}…`
          : cleaned
      }
      continue
    }

    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const cleanProps: Record<string, unknown> = {}
      for (const [propKey, propSchema] of Object.entries(value as Record<string, unknown>)) {
        cleanProps[propKey] = sanitizeSchemaNode(propSchema, rootDefs, depth + 1, seenRefs)
      }
      out.properties = cleanProps
      continue
    }

    if ((key === 'items' || key === 'additionalProperties') && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = sanitizeSchemaNode(value, rootDefs, depth + 1, seenRefs)
      continue
    }

    if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value
        .slice(0, 12)
        .map((variant) => sanitizeSchemaNode(variant, rootDefs, depth + 1, seenRefs))
      continue
    }

    out[key] = value
  }

  if (depth === 0) {
    out.type = 'object'
    if (!out.properties || typeof out.properties !== 'object' || Array.isArray(out.properties)) {
      out.properties = {}
    }
  }
  return out
}

/** Strips noisy/unsupported JSON Schema keywords and resolves local `$defs`/`definitions` refs. */
export function sanitizeMcpInputSchema(rawSchema: unknown): Record<string, unknown> {
  const source = rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)
    ? (rawSchema as Record<string, unknown>)
    : {}
  const rootDefs: Record<string, unknown> = {
    ...(source.definitions && typeof source.definitions === 'object' && !Array.isArray(source.definitions)
      ? (source.definitions as Record<string, unknown>)
      : {}),
    ...(source.$defs && typeof source.$defs === 'object' && !Array.isArray(source.$defs)
      ? (source.$defs as Record<string, unknown>)
      : {})
  }
  return sanitizeSchemaNode(source, rootDefs, 0, new Set())
}

/** Deterministic canonical JSON serialization for cryptographic hashing. */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(',')}}`
}

/** Computes a SHA-256 fingerprint over MCP tool identity, description, schema, and annotations. */
export function computeMcpToolFingerprint(
  serverId: string,
  remoteToolName: string,
  description: string,
  sanitizedInputSchema: Record<string, unknown>,
  annotations?: McpToolAnnotations
): string {
  const canonical = canonicalizeJson({
    serverId,
    name: remoteToolName,
    description: description.trim(),
    inputSchema: sanitizedInputSchema,
    annotations: annotations || null
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/** Builds a compact, bounded model-facing description for an MCP tool. */
export function buildMcpToolDescription(
  descriptor: Pick<McpRuntimeToolDescriptor, 'serverName' | 'name' | 'description' | 'annotations'>,
  maxChars = 480
): string {
  const tags: string[] = []
  if (descriptor.annotations?.readOnlyHint === true && descriptor.annotations.destructiveHint !== true) {
    tags.push('только чтение')
  } else if (descriptor.annotations?.destructiveHint === true) {
    tags.push('деструктивный')
  }
  const prefix = `[MCP: ${descriptor.serverName}]`
  const tagSuffix = tags.length > 0 ? ` (${tags.join(', ')})` : ''
  const body = descriptor.description.replace(/\s+/g, ' ').trim() || descriptor.name
  const full = `${prefix} ${body}${tagSuffix}`
  if (full.length <= maxChars) return full
  return `${full.slice(0, maxChars - 1)}…`
}

/** Extracts top-level parameter names from a sanitized inputSchema for keyword matching. */
export function extractSchemaPropertyKeys(schema: Record<string, unknown>): string[] {
  const props = schema.properties
  if (!props || typeof props !== 'object' || Array.isArray(props)) return []
  return Object.keys(props)
}
