import picomatch from 'picomatch'
import type { PlanStep } from '../../../shared/agentPlan'

function relative(value: string): string | undefined {
  const path = value.replace(/\\/g, '/')
  if (!path || /^(?:\/|[a-z]:)/i.test(path) || path.split('/').includes('..')) return
  return path.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '') || '.'
}

export function isPlanScopeTarget(target: string): boolean {
  const path = relative(target)
  return !!path && (path === '.' || /[\\/]$/.test(target) || picomatch.scan(path).isGlob)
}

const under = (file: string, root: string) => root === '.' || file.startsWith(root + '/')

// Use walkProject's glob semantics. A pattern without slashes matches basenames
// at any depth, whereas a pattern such as src/* matches just one directory.
function scopeFor(target: string) {
  const path = relative(target)
  if (!path) return
  const scan = picomatch.scan(path)
  if (scan.negated) return
  if (!scan.isGlob) return { base: path, mask: '**/*', matches: (file: string) => under(file, path) }
  try {
    const basename = !path.includes('/')
    const matches = picomatch(path, { dot: true, basename })
    // Alternation can escape the apparent directory before the first wildcard.
    if (path.includes('|')) return { base: '.', mask: path, matches }
    return { base: scan.base || '.', mask: basename ? '**/' + path : scan.glob, matches }
  } catch {
    return
  }
}

export function isPlanScopeMember(target: string, file: string): boolean {
  const path = relative(file)
  return !!path && path !== '.' && !!scopeFor(target)?.matches(path)
}

// Require a provable superset, independent of how many paths happened to match.
// For unfamiliar glob syntax accept the exact query or a full directory walk.
function covers(base: string, mask: string, root: string, pattern: string): boolean {
  const scan = picomatch.scan(pattern)
  if (!scan.isGlob || scan.negated) return false
  const prefix = scan.base ? (root === '.' ? scan.base : root + '/' + scan.base) : root
  if (base !== prefix && !under(base, prefix)) return false
  const query = pattern.includes('/') ? scan.glob : '**/' + pattern
  if (query === '**' || query === '**/*' || query === '**/**') return true
  if (base === prefix && query === mask) return true
  const recursive = query.startsWith('**/')
  if (!recursive && (base !== prefix || mask === '**' || !/^[\w.*?-]+$/.test(mask))) return false
  const name = recursive ? query.slice(3) : query
  const leaf = mask.slice(mask.lastIndexOf('/') + 1)
  if (mask.includes('|') || !/^[\w.*?-]+$/.test(leaf)) return false
  return name === '*' || name === leaf || /^\*\.[\w.-]+$/.test(name) && leaf.endsWith(name.slice(1))
}

interface SearchData {
  pattern: string
  count: number
  totalMatched: number
  partial?: boolean
  truncated?: boolean
  nextCursor?: string
  planScope?: { root: string; files: string[] }
}

/** Apply only a trusted, complete find_files result to its owning step. */
export function expandPlanScope(step: PlanStep, revision: number, data: unknown): boolean {
  const search = data as SearchData | undefined
  const inventory = search?.planScope
  if (!step.targets?.length || !step.obligations?.length || !inventory || typeof search?.pattern !== 'string' ||
      search.partial || search.truncated || search.nextCursor || !Array.isArray(inventory.files) || !inventory.files.length ||
      inventory.files.length !== search.count || search.count !== search.totalMatched) return false
  const { root, files } = inventory
  if (typeof root !== 'string' || relative(root) !== root || new Set(files).size !== files.length ||
      !files.every(file => typeof file === 'string' && relative(file) === file && file !== '.' && under(file, root))) return false
  const known = new Set(step.obligations.filter(o => o.kind !== 'check' || o.proof).map(o => relative(o.target)))
  const declared = new Set(step.targets.map(relative))
  let expanded = false
  for (const obligation of step.obligations.slice()) {
    const target = relative(obligation.target)
    if (!target || !declared.has(target) || obligation.kind === 'other' || obligation.kind === 'check' &&
        obligation.proof !== 'readback' && obligation.proof !== 'scope') continue
    const scope = scopeFor(target)
    const exact = root === '.' && search.pattern === target
    if (!scope || !exact && !covers(scope.base, scope.mask, root, search.pattern)) continue
    const members = files.filter(file => scope.matches(file))
    if (!members.length || members.includes(target)) continue
    // Keep the original target so plan updates cannot erase it. The inventory
    // alone proves no read or edit. Each member needs its own durable evidence.
    obligation.proof = 'scope'
    obligation.outcome = 'ok'
    obligation.revision = revision
    delete obligation.version
    delete obligation.callId
    for (const file of members) {
      if (known.has(file)) continue
      const member = {
        target: file, revision, kind: obligation.kind, source: 'declared' as const, outcome: 'pending' as const,
        ...(obligation.kind === 'check' && { proof: 'readback' as const })
      }
      step.obligations.push(member)
      known.add(file)
    }
    expanded = true
  }
  return expanded
}
