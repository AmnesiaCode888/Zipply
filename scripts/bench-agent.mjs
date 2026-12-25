#!/usr/bin/env node
/**
 * Live A/B benchmark runner for Zipply agent harness.
 * Usage:
 *   API_BASE_URL=https://api.deepseek.com/v1 API_KEY=sk-... \
 *     node scripts/bench-agent.mjs --models deepseek-chat --edit-mode hybrid --out docs/superpowers/baselines/bench.json
 */
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

function loadTs(relPath) {
  const file = path.resolve(relPath)
  const built = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(file, module)
  mod.filename = file
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, file)
  return mod.exports
}

function parseArg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`)
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback
}

const TASKS = [
  {
    id: 'bugfix-sum',
    prompt: 'Fix the off-by-one bug in math.js so `node --test math.test.js` passes, then report the result.',
    setup: async dir => {
      await fs.writeFile(path.join(dir, 'math.js'), 'exports.sumTo = n => { let s = 0; for (let i = 1; i < n; i++) s += i; return s }\n')
      await fs.writeFile(path.join(dir, 'math.test.js'), "const test = require('node:test'), assert = require('node:assert/strict'), { sumTo } = require('./math'); test('sumTo', () => assert.equal(sumTo(5), 15));\n")
    },
    check: async dir => (await fs.readFile(path.join(dir, 'math.js'), 'utf8')).includes('<= n')
  },
  {
    id: 'find-config-bug',
    prompt: 'Locate why config.json fails validation according to schema.js and fix config.json.',
    setup: async dir => {
      await fs.writeFile(path.join(dir, 'schema.js'), "exports.validate = c => Number.isInteger(c.port) && c.port > 0 && c.port < 65536\n")
      await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ host: 'localhost', port: '8080' }, null, 2) + '\n')
    },
    check: async dir => JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).port === 8080
  }
]

async function main() {
  const baseUrl = process.env.API_BASE_URL || 'https://api.deepseek.com/v1'
  const apiKey = process.env.API_KEY || ''
  const models = parseArg('models', 'deepseek-chat').split(',').map(s => s.trim()).filter(Boolean)
  const editMode = parseArg('edit-mode', 'hybrid')
  const enableCodeMode = process.argv.includes('--code-mode')
  const outPath = parseArg('out', '')

  if (!apiKey) {
    console.error('Set API_KEY (and optional API_BASE_URL) to run live benchmarks.')
    process.exit(1)
  }

  const { AgentRunner } = loadTs('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = loadTs('src/main/agent/agents/ZipplyAgent.ts')
  const { CodeModeTool } = loadTs('src/main/agent/tools/CodeModeTool.ts')
  const results = []

  for (const model of models) {
    for (const task of TASKS) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), `zipply-bench-${task.id}-`))
      await task.setup(dir)
      const agent = new ZipplyAgent()
      if (enableCodeMode) agent.addTool(new CodeModeTool())
      let summary
      const started = Date.now()
      await AgentRunner.run(
        agent,
        [{ role: 'user', content: task.prompt }],
        {
          baseUrl,
          apiKey,
          model,
          stream: true,
          workspacePath: dir,
          accessMode: 'automatic',
          editMode,
          runLimits: { rounds: 12, timeMs: 120_000 }
        },
        evt => {
          if (evt.type === 'run_summary') summary = evt.summary
        }
      )
      const passed = await task.check(dir).catch(() => false)
      results.push({
        model,
        task: task.id,
        editMode,
        codeMode: enableCodeMode,
        passed,
        rounds: summary?.rounds ?? 0,
        usage: summary?.usage ?? {},
        elapsedMs: summary?.elapsedMs ?? (Date.now() - started)
      })
      await fs.rm(dir, { recursive: true, force: true })
    }
  }

  const report = { timestamp: new Date().toISOString(), baseUrl, results }
  console.log('| Model | Task | Pass | Rounds | Prompt | Cached | Hit% | Output | Reasoning | ms |')
  console.log('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const r of results) {
    const u = r.usage || {}
    const hit = typeof u.cacheHitRate === 'number' ? `${(u.cacheHitRate * 100).toFixed(1)}%` : '-'
    console.log(`| ${r.model} | ${r.task} | ${r.passed ? 'PASS' : 'FAIL'} | ${r.rounds} | ${u.promptTokens ?? 0} | ${u.cachedTokens ?? 0} | ${hit} | ${u.completionTokens ?? 0} | ${u.reasoningTokens ?? 0} | ${r.elapsedMs} |`)
  }
  if (outPath) {
    await fs.mkdir(path.dirname(path.resolve(outPath)), { recursive: true })
    await fs.writeFile(path.resolve(outPath), JSON.stringify(report, null, 2) + '\n', 'utf8')
    console.log(`\nSaved JSON report to ${outPath}`)
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
