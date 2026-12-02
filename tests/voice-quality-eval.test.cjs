const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { normalizedWords, distance, countSequence, readWavInfo, validateEndpoint, loadManifest, loadResults, score, transcribe, detectWake } = require('../scripts/voice-quality-eval.cjs')

function wav(samples = 16000) {
  const b = Buffer.alloc(44 + samples * 2)
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
  b.write('data', 36); b.writeUInt32LE(samples * 2, 40)
  return b
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-quality-'))
  const file = path.join(dir, 'speech.wav')
  fs.writeFileSync(file, wav())
  const manifest = path.join(dir, 'manifest.json')
  fs.writeFileSync(manifest, JSON.stringify({ version: 1, clips: [
    { id: 'command', wav: 'speech.wav', reference: 'Зипли, привет!', rare_terms: ['Зипли'], wake: 'present' },
    { id: 'background', wav: 'speech.wav', reference: '', wake: 'absent' },
    { id: 'unmeasured', wav: 'speech.wav', reference: 'Привет' }
  ] }))
  return { dir, file, manifest, clips: loadManifest(manifest) }
}

test('normalization and edit distance measure words and Unicode characters predictably', () => {
  assert.deepEqual(normalizedWords('Ёлка, ZIPPLY!'), ['елка', 'zipply'])
  assert.equal(distance(['а', 'б'], ['а', 'в', 'г']), 2)
  assert.equal(distance([], ['а']), 1)
  assert.equal(countSequence(['зипли', 'х', 'зипли'], ['зипли']), 2)
  assert.equal(countSequence(['суперзипли'], ['зипли']), 0)
})

test('report counts insertion on silence, coverage, rare words and false events per hour', () => {
  const { dir, clips } = setup()
  try {
    const results = new Map([
      ['command', { transcript: 'зипли здравствуй', wake_events: [0.8] }],
      ['background', { transcript: 'привет', wake_events: [0.5, 0.9] }]
    ])
    const report = score(clips, results, { details: true })
    assert.equal(report.stt.clips_total, 3)
    assert.equal(report.stt.clips_measured, 2)
    assert.equal(report.stt.reference_words, 2)
    assert.equal(report.stt.word_errors, 2) // one substitution and one insertion on silence
    assert.equal(report.stt.wer, 1)
    assert.equal(report.stt.rare_term_recall, 1)
    assert.equal(report.wake.positive_clip_recall, 1)
    assert.equal(report.wake.negative_seconds, 1)
    assert.equal(report.wake.false_events_per_hour, 7200)
    assert.equal(report.clips[0].reference, undefined)
    assert.equal(score(clips, results, { showText: true }).clips[0].reference, 'Зипли, привет!')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('WAV, manifest and supplied results reject invalid input instead of claiming coverage', () => {
  const { dir, file, clips } = setup()
  try {
    assert.equal(readWavInfo(file).durationSeconds, 1)
    const invalid = path.join(dir, 'bad.wav')
    fs.writeFileSync(invalid, Buffer.from('not a wave'))
    assert.throws(() => readWavInfo(invalid), /WAV/)
    const results = path.join(dir, 'results.json')
    fs.writeFileSync(results, JSON.stringify({ version: 1, results: [{ id: 'unknown', transcript: 'x' }] }))
    assert.throws(() => loadResults(results, clips), /unknown or duplicate/)
    fs.writeFileSync(results, JSON.stringify({ version: 1, results: [{ id: 'background', wake_events: [1.01] }] }))
    assert.throws(() => loadResults(results, clips), /wake_events/)
    const noData = score(clips, new Map())
    assert.equal(noData.stt.wer, null)
    assert.equal(noData.wake.false_events_per_hour, null)
    assert.equal(noData.wake.positives_total, 1)
    assert.equal(noData.wake.positives_measured, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('endpoint requests are restricted to loopback and supply only explicitly selected WAVs', async () => {
  assert.equal(validateEndpoint('http://127.0.0.1:8123/v1/audio/transcriptions').hostname, '127.0.0.1')
  assert.throws(() => validateEndpoint('https://example.com/v1/audio/transcriptions'), /Only local/)
  assert.throws(() => validateEndpoint('http://key@127.0.0.1:8123/'), /Only local/)
  const { dir, clips } = setup()
  const previous = global.fetch
  const calls = []
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), redirect: init.redirect })
    return Response.json({ text: 'привет' })
  }
  try {
    const result = await transcribe('http://127.0.0.1:8123/v1/audio/transcriptions', clips, 'Зипли.', 'ru')
    assert.equal(result.output.size, 3)
    assert.equal(calls.length, 3)
    assert.equal(calls[0].body.prompt, 'Зипли.')
    assert.equal(calls[0].body.language, 'ru')
    assert.equal(calls[0].redirect, 'error')
    assert.equal(Buffer.from(calls[0].body.input_audio.data, 'base64').length, wav().length)
    calls.length = 0
    await transcribe('http://127.0.0.1:8123/v1/audio/transcriptions', clips.slice(0, 1), '')
    assert.equal(calls[0].body.language, undefined)
    await assert.rejects(() => transcribe('http://127.0.0.1:8123/v1/audio/transcriptions', clips, '', 'fr'), /Language/)
  } finally { global.fetch = previous; fs.rmSync(dir, { recursive: true, force: true }) }
})

test('CLI compares result files and omits transcripts unless explicitly requested', () => {
  const { dir, manifest } = setup()
  try {
    const results = path.join(dir, 'results.json')
    fs.writeFileSync(results, JSON.stringify({ version: 1, results: [{ id: 'command', transcript: 'Зипли привет', wake_events: [0.7] }] }))
    const run = spawnSync(process.execPath, ['scripts/voice-quality-eval.cjs', '--manifest', manifest, '--results', `test=${results}`, '--details'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const report = JSON.parse(run.stdout).reports[0]
    assert.equal(report.stt.wer, 0)
    assert.equal(report.stt.clips_measured, 1)
    assert.equal(report.wake.positives_measured, 1)
    assert.equal(report.clips[0].transcript, undefined)
    assert.equal(run.stdout.includes('Зипли привет'), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('bundled wake detector and VAD process a silent PCM WAV without a false trigger', async () => {
  const { dir, clips } = setup()
  try {
    const result = await detectWake([clips[1]], 'balanced')
    assert.deepEqual(result.get('background').wake_events, [])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
