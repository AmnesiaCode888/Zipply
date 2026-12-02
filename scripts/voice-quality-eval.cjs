#!/usr/bin/env node
'use strict'

// Local, opt-in evaluation. Audio is never recorded and no URLs except loopback are accepted.
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const { performance } = require('node:perf_hooks')
const { domainToASCII, pathToFileURL } = require('node:url')

const ROOT = path.resolve(__dirname, '..')
const MAX_STT_WAV_BYTES = 9 * 1024 * 1024
const FRAME_SAMPLES = 1280
const SAMPLE_RATE = 16000

function normalizedWords(text) {
  return String(text).normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(/\s+/u).filter(Boolean)
}

function distance(reference, hypothesis) {
  // Two rows: memory is bounded by the shorter sequence, not by their product.
  if (hypothesis.length > reference.length) [reference, hypothesis] = [hypothesis, reference]
  let prev = Array.from({ length: hypothesis.length + 1 }, (_, i) => i)
  for (let i = 1; i <= reference.length; i++) {
    const next = [i]
    for (let j = 1; j <= hypothesis.length; j++) {
      next[j] = Math.min(prev[j] + 1, next[j - 1] + 1, prev[j - 1] + (reference[i - 1] === hypothesis[j - 1] ? 0 : 1))
    }
    prev = next
  }
  return prev[hypothesis.length]
}

function countSequence(words, phrase) {
  if (!phrase.length) return 0
  let count = 0
  for (let i = 0; i <= words.length - phrase.length;) {
    if (phrase.every((word, j) => words[i + j] === word)) { count++; i += phrase.length }
    else i++
  }
  return count
}

function readWavInfo(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const fileSize = fs.fstatSync(fd).size
    const header = Buffer.alloc(12)
    if (fs.readSync(fd, header, 0, 12, 0) !== 12 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Expected a RIFF WAV file')
    let format = null
    let data = null
    let pos = 12
    const chunkHeader = Buffer.alloc(8)
    while (pos + 8 <= fileSize) {
      fs.readSync(fd, chunkHeader, 0, 8, pos)
      const tag = chunkHeader.toString('ascii', 0, 4)
      const length = chunkHeader.readUInt32LE(4)
      const start = pos + 8
      if (start + length > fileSize) throw new Error('Truncated WAV chunk')
      if (tag === 'fmt ') {
        if (length < 16) throw new Error('Invalid WAV format')
        const fmt = Buffer.alloc(Math.min(length, 40))
        fs.readSync(fd, fmt, 0, fmt.length, start)
        format = { encoding: fmt.readUInt16LE(0), channels: fmt.readUInt16LE(2), sampleRate: fmt.readUInt32LE(4), byteRate: fmt.readUInt32LE(8), blockAlign: fmt.readUInt16LE(12), bits: fmt.readUInt16LE(14) }
      } else if (tag === 'data' && data === null) data = { offset: start, length }
      pos = start + length + (length % 2)
      if (format && data) break
    }
    if (!format || !data || !format.byteRate || !format.blockAlign || !format.sampleRate || !format.channels || data.length % format.blockAlign !== 0 || format.byteRate !== format.sampleRate * format.blockAlign) throw new Error('WAV has no valid audio data')
    return { ...format, ...data, durationSeconds: data.length / format.blockAlign / format.sampleRate, fileSize }
  } finally { fs.closeSync(fd) }
}

function validateEndpoint(value) {
  const url = new URL(value)
  const host = domainToASCII(url.hostname).toLowerCase().replace(/^\[|\]$/g, '')
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(host) || url.username || url.password || url.search || url.hash) throw new Error('Only local HTTP endpoints without credentials, query, or fragment are allowed')
  return url
}

function loadManifest(filename) {
  const manifestPath = path.resolve(filename)
  const source = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (source.version !== 1 || !Array.isArray(source.clips) || source.clips.length === 0) throw new Error('Manifest must have version 1 and a nonempty clips array')
  const ids = new Set()
  return source.clips.map(clip => {
    if (!clip || typeof clip.id !== 'string' || !clip.id.trim() || ids.has(clip.id) || typeof clip.wav !== 'string' || !clip.wav.trim()) throw new Error('Each clip must have a unique nonempty id and WAV path')
    ids.add(clip.id)
    if (clip.reference !== undefined && typeof clip.reference !== 'string') throw new Error(`Invalid reference: ${clip.id}`)
    if (clip.wake !== undefined && !['present', 'absent'].includes(clip.wake)) throw new Error(`Invalid wake label: ${clip.id}`)
    if (clip.rare_terms !== undefined && (!Array.isArray(clip.rare_terms) || clip.rare_terms.some(term => typeof term !== 'string' || !normalizedWords(term).length))) throw new Error(`Invalid rare_terms: ${clip.id}`)
    const file = path.resolve(path.dirname(manifestPath), clip.wav)
    const audio = readWavInfo(file)
    if (audio.durationSeconds <= 0) throw new Error(`WAV must contain audio: ${clip.id}`)
    return { ...clip, file, audio }
  })
}

function loadResults(filename, clips) {
  const input = JSON.parse(fs.readFileSync(filename, 'utf8'))
  if (input.version !== 1 || !Array.isArray(input.results)) throw new Error('Results must have version 1 and a results array')
  const byId = new Map(clips.map(c => [c.id, c]))
  const output = new Map()
  for (const result of input.results) {
    const clip = byId.get(result?.id)
    if (!clip || output.has(result.id)) throw new Error('Results contain an unknown or duplicate clip id')
    if (result.transcript !== undefined && typeof result.transcript !== 'string') throw new Error(`Invalid transcript: ${result.id}`)
    if (result.wake_events !== undefined && (!Array.isArray(result.wake_events) || result.wake_events.some(t => !Number.isFinite(t) || t < 0 || t > clip.audio.durationSeconds))) throw new Error(`Invalid wake_events: ${result.id}`)
    output.set(result.id, result)
  }
  return output
}

function score(clips, results, options = {}) {
  let wordErrors = 0, referenceWords = 0, characterErrors = 0, referenceCharacters = 0, sttMeasured = 0, sttTotal = 0
  let termHits = 0, termTotal = 0, positives = 0, detected = 0, positiveExtraEvents = 0, negatives = 0, falseEvents = 0, negativeSeconds = 0
  let positiveTotal = 0, negativeTotal = 0
  const details = []
  for (const clip of clips) {
    const result = results.get(clip.id) || {}
    const item = { id: clip.id }
    if (clip.reference !== undefined) {
      sttTotal++
      if (typeof result.transcript === 'string') {
        sttMeasured++
        const ref = normalizedWords(clip.reference)
        const hyp = normalizedWords(result.transcript)
        const refChars = Array.from(ref.join(''))
        const hypChars = Array.from(hyp.join(''))
        const we = distance(ref, hyp), ce = distance(refChars, hypChars)
        wordErrors += we; referenceWords += ref.length; characterErrors += ce; referenceCharacters += refChars.length
        item.word_errors = we; item.reference_words = ref.length
        for (const term of clip.rare_terms || []) {
          const words = normalizedWords(term)
          const expected = countSequence(ref, words)
          const actual = countSequence(hyp, words)
          termTotal += expected
          termHits += Math.min(expected, actual)
        }
        if (options.showText) { item.reference = clip.reference; item.transcript = result.transcript }
      }
    }
    if (clip.wake === 'present') positiveTotal++
    if (clip.wake === 'absent') negativeTotal++
    if (Array.isArray(result.wake_events)) {
      item.wake_event_count = result.wake_events.length
      if (clip.wake === 'present') { positives++; if (result.wake_events.length) detected++; positiveExtraEvents += Math.max(0, result.wake_events.length - 1) }
      if (clip.wake === 'absent') { negatives++; falseEvents += result.wake_events.length; negativeSeconds += clip.audio.durationSeconds }
    }
    if (options.details || options.showText) details.push(item)
  }
  const output = {
    stt: { clips_measured: sttMeasured, clips_total: sttTotal, word_errors: wordErrors, reference_words: referenceWords, wer: referenceWords ? wordErrors / referenceWords : null,
      character_errors: characterErrors, reference_characters: referenceCharacters, cer: referenceCharacters ? characterErrors / referenceCharacters : null,
      rare_terms_found: termHits, rare_terms_expected: termTotal, rare_term_recall: termTotal ? termHits / termTotal : null },
    wake: { positives_measured: positives, positives_total: positiveTotal, positive_clips_detected: detected, positive_clip_recall: positives ? detected / positives : null, additional_events_on_positive_clips: positiveExtraEvents,
      negatives_measured: negatives, negatives_total: negativeTotal, negative_seconds: negativeSeconds, false_events: falseEvents,
      false_events_per_hour: negativeSeconds ? falseEvents * 3600 / negativeSeconds : null }
  }
  if (options.details || options.showText) output.clips = details
  return output
}

async function transcribe(endpoint, clips, prompt, language = 'auto') {
  if (!['auto', 'ru', 'en'].includes(language)) throw new Error('Language must be auto, ru, or en')
  const url = validateEndpoint(endpoint)
  const output = new Map()
  const durations = []
  for (const clip of clips) {
    if (clip.reference === undefined) continue
    if (clip.audio.fileSize > MAX_STT_WAV_BYTES) throw new Error(`WAV exceeds local STT request limit: ${clip.id}`)
    const audio = fs.readFileSync(clip.file)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 90000)
    const start = performance.now()
    try {
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: controller.signal,
        body: JSON.stringify({ input_audio: { data: audio.toString('base64'), format: 'wav' }, ...(prompt ? { prompt } : {}), ...(language !== 'auto' ? { language } : {}) }) })
      if (!response.ok) throw new Error(`Local STT returned HTTP ${response.status}`)
      const json = await response.json()
      if (typeof json.text !== 'string') throw new Error('Local STT returned no transcript')
      durations.push(performance.now() - start)
      output.set(clip.id, { id: clip.id, transcript: json.text })
    } finally { clearTimeout(timer) }
  }
  durations.sort((a, b) => a - b)
  const middle = Math.floor(durations.length / 2)
  const median = !durations.length ? null : durations.length % 2 ? durations[middle] : (durations[middle - 1] + durations[middle]) / 2
  return { output, latency: { requests: durations.length, median_ms: median,
    p95_ms: durations.length ? durations[Math.ceil(durations.length * 0.95) - 1] : null } }
}

function loadTypeScript(file) {
  const esbuild = require('esbuild')
  const result = esbuild.buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const loaded = new Module(file, module)
  loaded.filename = file
  loaded.paths = Module._nodeModulePaths(ROOT)
  loaded._compile(result.outputFiles[0].text, file)
  return loaded.exports
}

async function detectWake(clips, preset = 'balanced') {
  if (!['balanced', 'strict', 'sensitive'].includes(preset)) throw new Error('Wake preset must be balanced, strict, or sensitive')
  const voice = path.join(ROOT, 'src/renderer/src/voice')
  const assets = path.join(ROOT, 'src/renderer/public/models/wakeword')
  const wasmPaths = pathToFileURL(`${path.join(ROOT, 'node_modules/onnxruntime-web/dist')}${path.sep}`).href
  const { WakeWordOnnxRunner } = loadTypeScript(path.join(voice, 'wakeword-onnx-runner.ts'))
  const { SileroVadRunner } = loadTypeScript(path.join(voice, 'silero-vad-runner.ts'))
  const { WakeWordEngine } = loadTypeScript(path.join(voice, 'wakeword-engine.ts'))
  const { getSensitivityParams } = loadTypeScript(path.join(voice, 'wakeword-preferences.ts'))
  const runner = new WakeWordOnnxRunner({ melspecUrl: path.join(assets, 'melspectrogram.onnx'), embeddingUrl: path.join(assets, 'embedding_model.onnx'), classifierUrl: path.join(assets, 'zipply.onnx'), wasmPaths })
  const vad = new SileroVadRunner({ modelUrl: path.join(assets, 'silero_vad.onnx'), wasmPaths })
  let clock = 0, warmup = true, currentEvents = [], duration = 0
  const output = new Map()
  try {
    await runner.init()
    await vad.init()
    for (const clip of clips) {
      if (!clip.wake) continue
      // Each labeled clip is independent; don't carry the preceding clip's noise floor.
      const engine = new WakeWordEngine({ runner, ...getSensitivityParams(preset), now: () => clock, onDetected: () => {
        if (!warmup) currentEvents.push(Math.min(duration, Math.max(0, (clock - 1600) / 1000)))
        engine.reset()
      } })
      const info = clip.audio
      if (info.encoding !== 1 || info.channels !== 1 || info.sampleRate !== SAMPLE_RATE || info.bits !== 16 || info.blockAlign !== 2) throw new Error(`Wake evaluation requires 16 kHz mono PCM16 WAV: ${clip.id}`)
      const fd = fs.openSync(clip.file, 'r')
      try {
        clock = 0; warmup = true; currentEvents = []; duration = info.durationSeconds
        engine.reset(true); vad.reset()
        for (let i = 0; i < 20; i++) { const frame = new Float32Array(FRAME_SAMPLES); clock += 80; await engine.pushAudio(frame, await vad.processAudio(frame)) }
        warmup = false
        const bytes = Buffer.alloc(FRAME_SAMPLES * 2)
        for (let position = 0; position < info.length; position += bytes.length) {
          bytes.fill(0)
          const actual = fs.readSync(fd, bytes, 0, Math.min(bytes.length, info.length - position), info.offset + position)
          const frame = new Float32Array(FRAME_SAMPLES)
          for (let i = 0; i < actual / 2; i++) frame[i] = bytes.readInt16LE(i * 2) / 32768
          clock += 80
          await engine.pushAudio(frame, await vad.processAudio(frame))
        }
        // Let the streaming detector finish recognising a word at the end of a clip.
        // Negative duration excludes this synthetic tail, so its FAR is conservative.
        for (let i = 0; i < 10; i++) { const frame = new Float32Array(FRAME_SAMPLES); clock += 80; await engine.pushAudio(frame, await vad.processAudio(frame)) }
        output.set(clip.id, { id: clip.id, wake_events: currentEvents })
      } finally { fs.closeSync(fd) }
    }
  } finally { await runner.dispose(); await vad.dispose() }
  return output
}

function parseNamed(value) {
  const i = value.indexOf('=')
  if (i <= 0 || !value.slice(i + 1)) throw new Error('Use NAME=VALUE')
  return [value.slice(0, i), value.slice(i + 1)]
}

async function main(args) {
  let manifest, wakePreset, details = false, showText = false, prompt = '', language = 'auto'
  const sources = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--manifest') manifest = args[++i]
    else if (arg === '--results') sources.push({ type: 'results', pair: parseNamed(args[++i] || '') })
    else if (arg === '--stt') sources.push({ type: 'stt', pair: parseNamed(args[++i] || '') })
    else if (arg === '--wake') wakePreset = args[++i]
    else if (arg === '--prompt') prompt = args[++i] || ''
    else if (arg === '--language') language = args[++i] || ''
    else if (arg === '--details') details = true
    else if (arg === '--show-text') showText = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!manifest || (!sources.length && !wakePreset)) throw new Error('Usage: node scripts/voice-quality-eval.cjs --manifest FILE [--results NAME=FILE | --stt NAME=http://127.0.0.1:PORT/v1/audio/transcriptions] [--wake balanced|strict|sensitive] [--prompt TEXT] [--language auto|ru|en] [--details] [--show-text]')
  if (!['auto', 'ru', 'en'].includes(language)) throw new Error('Language must be auto, ru, or en')
  const clips = loadManifest(manifest)
  const wake = wakePreset ? await detectWake(clips, wakePreset) : new Map()
  if (!sources.length) sources.push({ type: 'results', pair: ['wake', null] })
  const reports = []
  const names = new Set()
  for (const source of sources) {
    const [name, value] = source.pair
    if (names.has(name)) throw new Error('Model names must be unique')
    names.add(name)
    let results, latency
    if (source.type === 'stt') { const data = await transcribe(value, clips, prompt, language); results = data.output; latency = data.latency }
    else results = value ? loadResults(value, clips) : new Map()
    if (wakePreset) for (const [id, detection] of wake) results.set(id, { ...results.get(id), ...detection })
    const report = { name, ...score(clips, results, { details, showText }) }
    if (latency) report.stt_latency = latency
    reports.push(report)
  }
  process.stdout.write(`${JSON.stringify({ version: 1, normalization: 'NFKC, case-folded, ё=е, punctuation removed; CER excludes spaces', wake_preset: wakePreset || null, stt_language: language, reports }, null, 2)}\n`)
}

module.exports = { normalizedWords, distance, countSequence, readWavInfo, validateEndpoint, loadManifest, loadResults, score, detectWake, transcribe }
if (require.main === module) main(process.argv.slice(2)).catch(error => { process.stderr.write(`voice-quality-eval: ${error.message}\n`); process.exitCode = 1 })
