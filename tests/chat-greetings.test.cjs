const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const out = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file)
  m.paths = module.paths
  m._compile(out.outputFiles[0].text, m.filename)
  return m.exports
}

test('greetings cover all local time periods with rich unique phrases', () => {
  const { greetingForTime, greetingPeriodForTime, greetingsForPeriod } = load(
    'src/renderer/src/chat-greetings.ts'
  )

  const cases = [
    ['2026-11-28T02:15:00', 'night'],
    ['2026-11-28T08:30:00', 'morning'],
    ['2026-11-28T14:45:00', 'day'],
    ['2026-11-28T20:10:00', 'evening']
  ]

  for (const [iso, expectedPeriod] of cases) {
    const date = new Date(iso)
    assert.equal(greetingPeriodForTime(date), expectedPeriod)
    const pool = greetingsForPeriod(expectedPeriod)
    assert.ok(pool.length >= 70, `${expectedPeriod} pool should have at least 70 phrases`)
    assert.equal(new Set(pool).size, pool.length, `${expectedPeriod} pool should have unique phrases`)
    assert.ok(pool.includes(greetingForTime(date)))
  }
})

test('greeting delays stay within 3-50 seconds and thinking pauses stay brief', () => {
  const {
    greetingMinDelayMs,
    greetingMaxDelayMs,
    greetingThinkMinMs,
    greetingThinkMaxMs,
    nextGreetingDelayMs,
    nextThinkingDurationMs
  } = load('src/renderer/src/chat-greetings.ts')

  assert.equal(greetingMinDelayMs, 3_000)
  assert.equal(greetingMaxDelayMs, 50_000)
  assert.equal(nextGreetingDelayMs(() => 0), 3_000)
  assert.equal(nextGreetingDelayMs(() => 0.999999999), 50_000)
  assert.equal(nextGreetingDelayMs(() => 0, { isFirst: true }), 3_000)
  assert.equal(nextGreetingDelayMs(() => 0.999999999, { isFirst: true }), 7_000)
  assert.ok(nextGreetingDelayMs(() => 0.5) < 10_000)
  assert.equal(nextThinkingDurationMs(() => 0), greetingThinkMinMs)
  assert.equal(nextThinkingDurationMs(() => 0.999999), greetingThinkMaxMs)

  for (let i = 0; i < 100; i++) {
    const delay = nextGreetingDelayMs()
    assert.ok(delay >= 3_000 && delay <= 50_000)
    const think = nextThinkingDurationMs()
    assert.ok(think >= greetingThinkMinMs && think <= greetingThinkMaxMs)
  }
})

test('nextConversationalGreeting avoids repeating recent phrases until exhausted', () => {
  const { nextConversationalGreeting } = load('src/renderer/src/chat-greetings.ts')
  const now = new Date('2026-11-28T15:00:00')
  const seen = new Set()
  let current = 'Привет!'

  for (let i = 0; i < 60; i++) {
    const next = nextConversationalGreeting(now, { current, recent: seen })
    assert.notEqual(next, current)
    assert.equal(seen.has(next), false)
    seen.add(next)
    current = next
  }
})
