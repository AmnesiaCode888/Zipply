const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

function walkTsFiles(dir) {
  const result = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'public' || entry.name === 'assets' || entry.name === 'node_modules') continue
      result.push(...walkTsFiles(full))
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      result.push(full)
    }
  }
  return result
}

function isPureTypeClause(clause) {
  const trimmed = clause.trim()
  if (/^type\b/.test(trimmed)) return true
  const braced = trimmed.match(/^\{([\s\S]*)\}$/)
  if (!braced) return false
  const parts = braced[1]
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
  return parts.length > 0 && parts.every(part => /^type\s+/.test(part))
}

function findRuntimeCycles(srcRoot) {
  const files = walkTsFiles(srcRoot)
  const fileSet = new Set(files)
  const adj = new Map()
  const stmtRe = /(?:^|\n)\s*(?:import|export)\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    const deps = new Set()
    let match
    while ((match = stmtRe.exec(content)) !== null) {
      const clause = match[1]
      const spec = match[2] || match[3]
      if (!spec || !spec.startsWith('.')) continue
      if (clause && isPureTypeClause(clause)) continue
      const base = path.resolve(path.dirname(file), spec)
      const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]
      for (const candidate of candidates) {
        if (fileSet.has(candidate)) {
          deps.add(candidate)
          break
        }
      }
    }
    adj.set(file, [...deps])
  }

  const state = new Map()
  const stack = []
  const cycles = []

  function dfs(node) {
    state.set(node, 1)
    stack.push(node)
    for (const next of adj.get(node) || []) {
      const st = state.get(next) || 0
      if (st === 1) {
        const idx = stack.indexOf(next)
        cycles.push(
          stack
            .slice(idx)
            .concat(next)
            .map(p => path.relative(process.cwd(), p).replace(/\\/g, '/'))
        )
      } else if (st === 0) {
        dfs(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }

  for (const file of files) {
    if (!state.get(file)) dfs(file)
  }
  return cycles
}

test('src/ has zero runtime circular module dependencies', () => {
  const cycles = findRuntimeCycles(path.resolve('src'))
  assert.deepEqual(cycles, [], `Found ${cycles.length} runtime circular dependencies:\n${cycles.map(c => c.join(' -> ')).join('\n')}`)
})

test('main/services/pathUtils.ts has no upward dependency on agent/', () => {
  const content = fs.readFileSync(path.resolve('src/main/services/pathUtils.ts'), 'utf8')
  assert.doesNotMatch(content, /from\s+['"][^'"]*agent\//)
})
