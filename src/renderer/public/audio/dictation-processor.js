class DictationResamplerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    const processorOptions = (options && options.processorOptions) || {}
    this.targetSampleRate = processorOptions.targetSampleRate || 16000
    this.frameSize = processorOptions.frameSize || 1280
    this.ratio = sampleRate / this.targetSampleRate
    this.srcOffset = 0
    this.buffer = new Float32Array(this.frameSize)
    this.filled = 0
    this.lastSample = 0
    this.hasLastSample = false

    // 1st-order high-pass (~80 Hz) removes DC offset, 50/60 Hz hum, and desk thumps before decimation.
    const rc = 1 / (2 * Math.PI * 80)
    const dt = 1 / sampleRate
    this.hpAlpha = rc / (rc + dt)
    this.hpPrevIn = 0
    this.hpPrevOut = 0

    // A windowed-sinc low-pass removes energy above the new Nyquist frequency
    // before decimation. Keep its delay line across render quanta. At 48 kHz,
    // 129 taps add only 1.33 ms of group delay.
    this.filterTaps = this.ratio > 1 ? 129 : 0
    this.filterCoefficients = new Float32Array(this.filterTaps)
    this.filterHistory = new Float32Array(this.filterTaps * 2)
    this.filterIndex = 0
    if (this.filterTaps) {
      const cutoff = Math.min(this.targetSampleRate * 0.45, sampleRate * 0.45)
      const normalizedCutoff = cutoff / sampleRate
      const middle = (this.filterTaps - 1) / 2
      let sum = 0
      for (let i = 0; i < this.filterTaps; i++) {
        const x = i - middle
        const sinc = x === 0
          ? 2 * normalizedCutoff
          : Math.sin(2 * Math.PI * normalizedCutoff * x) / (Math.PI * x)
        const window = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (this.filterTaps - 1))
        const coefficient = sinc * window
        this.filterCoefficients[i] = coefficient
        sum += coefficient
      }
      for (let i = 0; i < this.filterTaps; i++) this.filterCoefficients[i] /= sum
    }
  }

  conditionSample(x) {
    const y = this.hpAlpha * (this.hpPrevOut + x - this.hpPrevIn)
    this.hpPrevIn = x
    this.hpPrevOut = y
    if (!this.filterTaps) return y
    const index = this.filterIndex
    this.filterHistory[index] = y
    this.filterHistory[index + this.filterTaps] = y
    let filtered = 0
    for (let i = 0; i < this.filterTaps; i++) {
      filtered += this.filterCoefficients[i] * this.filterHistory[index + this.filterTaps - i]
    }
    this.filterIndex = (index + 1) % this.filterTaps
    return filtered
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || input.length === 0) return true
    const ch0 = input[0]
    if (!ch0 || ch0.length === 0) return true

    const conditioned = new Float32Array(ch0.length)
    if (input.length > 1) {
      const inv = 1 / input.length
      for (let i = 0; i < ch0.length; i++) {
        let sum = 0
        for (let c = 0; c < input.length; c++) sum += input[c][i]
        conditioned[i] = this.conditionSample(sum * inv)
      }
    } else {
      for (let i = 0; i < ch0.length; i++) {
        conditioned[i] = this.conditionSample(ch0[i])
      }
    }

    if (this.ratio === 1) {
      this.pushSamples(conditioned)
      return true
    }

    let pos = this.srcOffset
    const len = conditioned.length
    const prev = this.hasLastSample ? this.lastSample : conditioned[0]
    // Do not guess the next sample at a block boundary. Defer interpolation
    // until the next render quantum and use lastSample when pos is negative.
    while (pos < len - 1) {
      let sample
      if (pos < 0) {
        const frac = pos + 1
        sample = prev + (conditioned[0] - prev) * frac
      } else {
        const idx = Math.floor(pos)
        const frac = pos - idx
        const s0 = conditioned[idx]
        const s1 = conditioned[idx + 1]
        sample = s0 + (s1 - s0) * frac
      }
      this.buffer[this.filled++] = sample
      if (this.filled === this.frameSize) {
        const out = this.buffer
        this.buffer = new Float32Array(this.frameSize)
        this.filled = 0
        this.port.postMessage(out, [out.buffer])
      }
      pos += this.ratio
    }

    this.srcOffset = pos - len
    this.lastSample = conditioned[len - 1]
    this.hasLastSample = true
    return true
  }

  pushSamples(samples) {
    let i = 0
    while (i < samples.length) {
      const take = Math.min(this.frameSize - this.filled, samples.length - i)
      this.buffer.set(samples.subarray(i, i + take), this.filled)
      this.filled += take
      i += take
      if (this.filled === this.frameSize) {
        const out = this.buffer
        this.buffer = new Float32Array(this.frameSize)
        this.filled = 0
        this.port.postMessage(out, [out.buffer])
      }
    }
  }
}

registerProcessor('dictation-resampler', DictationResamplerProcessor)
