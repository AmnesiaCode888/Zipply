const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const processorSource = fs.readFileSync(path.join(__dirname, '../src/renderer/public/audio/dictation-processor.js'), 'utf8')

function runWorklet(inputRate, channels, blockSizes, outputRate = 16000) {
  let Processor
  const frames = []
  class MockAudioWorkletProcessor {
    constructor() { this.port = { postMessage(frame) { frames.push(new Float32Array(frame)) } } }
  }
  vm.runInNewContext(processorSource, {
    AudioWorkletProcessor: MockAudioWorkletProcessor,
    sampleRate: inputRate,
    Float32Array,
    Math,
    registerProcessor: (_name, ctor) => { Processor = ctor }
  })
  const processor = new Processor({ processorOptions: { targetSampleRate: outputRate, frameSize: 128 } })
  let offset = 0
  let blockIndex = 0
  while (offset < channels[0].length) {
    const end = Math.min(channels[0].length, offset + blockSizes[blockIndex++ % blockSizes.length])
    processor.process([channels.map(channel => channel.subarray(offset, end))])
    offset = end
  }
  const output = new Float32Array(frames.length * 128 + processor.filled)
  frames.forEach((frame, i) => output.set(frame, i * 128))
  output.set(processor.buffer.subarray(0, processor.filled), frames.length * 128)
  return output
}

function sine(rate, frequency, duration = 1) {
  return Float32Array.from({ length: Math.round(rate * duration) }, (_, i) => Math.sin(2 * Math.PI * frequency * i / rate))
}

function rms(samples, skip = 2000) {
  let energy = 0
  for (let i = skip; i < samples.length; i++) energy += samples[i] * samples[i]
  return Math.sqrt(energy / (samples.length - skip))
}

test('worklet resamples 48 kHz, 44.1 kHz and 16 kHz to the correct length', () => {
  for (const rate of [48000, 44100, 16000]) {
    const output = runWorklet(rate, [sine(rate, 1000)], [128])
    assert.ok(Math.abs(output.length - 16000) <= 1, `${rate} Hz produced ${output.length} samples`)
  }
})

test('resampling is continuous and independent of audio render block boundaries', () => {
  for (const rate of [48000, 44100, 16000]) {
    const input = sine(rate, 3100, 0.37)
    const fixed = runWorklet(rate, [input], [128])
    const varied = runWorklet(rate, [input], [1, 17, 128, 3, 251, 63])
    const single = runWorklet(rate, [input], [input.length])
    assert.equal(fixed.length, varied.length)
    assert.equal(fixed.length, single.length)
    let maxDelta = 0
    for (let i = 0; i < fixed.length; i++) {
      maxDelta = Math.max(maxDelta, Math.abs(fixed[i] - varied[i]), Math.abs(fixed[i] - single[i]))
    }
    assert.ok(maxDelta < 1e-5, `${rate} Hz block-dependent error ${maxDelta}`)
  }
})

test('anti-alias filtering preserves speech frequencies and rejects out-of-band audio', () => {
  for (const rate of [48000, 44100]) {
    const speech = rms(runWorklet(rate, [sine(rate, 6000)], [128]))
    const alias = rms(runWorklet(rate, [sine(rate, 12000)], [128]))
    const reference = rms(runWorklet(rate, [sine(rate, 1000)], [128]))
    assert.ok(speech / reference > 0.85, `${rate} Hz speech gain ${speech / reference}`)
    const aliasDb = 20 * Math.log10(alias / reference)
    assert.ok(aliasDb < -45, `${rate} Hz alias suppression ${aliasDb.toFixed(1)} dB`)
  }
})

test('stereo channels are averaged before resampling', () => {
  const rate = 48000
  const channel = sine(rate, 1000, 0.25)
  const inverted = Float32Array.from(channel, value => -value)
  const output = runWorklet(rate, [channel, inverted], [128])
  assert.ok(output.every(value => value === 0))
})
