const SAMPLE_RATE = 16000
const N_FFT = 400
const N_BINS = N_FFT / 2 + 1 // 201
const HOP_LENGTH = 160
const N_MELS = 80
const CHUNK_SECONDS = 8
export const SMART_TURN_SAMPLES = CHUNK_SECONDS * SAMPLE_RATE // 128000
export const SMART_TURN_FRAMES = 800

let cachedTables: {
  hann: Float32Array
  twCos: Float32Array
  twSin: Float32Array
  dft25Cos: Float32Array
  dft25Sin: Float32Array
  cos16: Float32Array
  sin16: Float32Array
  melFilters: Float32Array
} | null = null

const BIT_REV_16 = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15]

function buildMelFilters(): Float32Array {
  const fftFreqs = new Float64Array(N_BINS)
  for (let k = 0; k < N_BINS; k++) {
    fftFreqs[k] = (k * SAMPLE_RATE) / N_FFT
  }

  const minMel = 0.0
  const maxMel = 45.245640471924965
  const nPoints = N_MELS + 2
  const mels = new Float64Array(nPoints)
  for (let i = 0; i < nPoints; i++) {
    mels[i] = minMel + ((maxMel - minMel) * i) / (nPoints - 1)
  }

  const fMin = 0.0
  const fSp = 200.0 / 3.0
  const minLogHz = 1000.0
  const minLogMel = (minLogHz - fMin) / fSp
  const logStep = Math.log(6.4) / 27.0

  const freqs = new Float64Array(nPoints)
  for (let i = 0; i < nPoints; i++) {
    const mel = mels[i]
    freqs[i] = mel >= minLogMel ? minLogHz * Math.exp(logStep * (mel - minLogMel)) : fMin + fSp * mel
  }

  const weights = new Float32Array(N_MELS * N_BINS)
  for (let m = 0; m < N_MELS; m++) {
    const fLow = freqs[m]
    const fCenter = freqs[m + 1]
    const fHigh = freqs[m + 2]
    const dLow = fCenter - fLow
    const dHigh = fHigh - fCenter
    const enorm = 2.0 / (fHigh - fLow)

    const rowBase = m * N_BINS
    for (let k = 0; k < N_BINS; k++) {
      const f = fftFreqs[k]
      const lower = -(fCenter - f) / dLow + 1.0
      const upper = (fHigh - f) / dHigh
      const val = Math.max(0.0, Math.min(lower, upper))
      weights[rowBase + k] = val * enorm
    }
  }
  return weights
}

function getTables() {
  if (cachedTables) return cachedTables

  const hann = new Float32Array(N_FFT)
  for (let n = 0; n < N_FFT; n++) {
    hann[n] = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * n) / N_FFT))
  }

  // Exact mixed-radix 400 = 16 * 25 FFT tables
  const twCos = new Float32Array(16 * 25)
  const twSin = new Float32Array(16 * 25)
  for (let k1 = 0; k1 < 16; k1++) {
    for (let n1 = 0; n1 < 25; n1++) {
      const angle = (-2.0 * Math.PI * k1 * n1) / N_FFT
      twCos[k1 * 25 + n1] = Math.cos(angle)
      twSin[k1 * 25 + n1] = Math.sin(angle)
    }
  }

  const dft25Cos = new Float32Array(25 * 25)
  const dft25Sin = new Float32Array(25 * 25)
  for (let k2 = 0; k2 < 25; k2++) {
    for (let n1 = 0; n1 < 25; n1++) {
      const angle = (-2.0 * Math.PI * k2 * n1) / 25
      dft25Cos[k2 * 25 + n1] = Math.cos(angle)
      dft25Sin[k2 * 25 + n1] = Math.sin(angle)
    }
  }

  const cos16 = new Float32Array(8)
  const sin16 = new Float32Array(8)
  for (let j = 0; j < 8; j++) {
    const angle = (-2.0 * Math.PI * j) / 16
    cos16[j] = Math.cos(angle)
    sin16[j] = Math.sin(angle)
  }

  cachedTables = {
    hann,
    twCos,
    twSin,
    dft25Cos,
    dft25Sin,
    cos16,
    sin16,
    melFilters: buildMelFilters()
  }
  return cachedTables
}

function sampleReflect(arr: Float32Array, idx: number): number {
  const n = arr.length
  if (idx < 0) return arr[Math.min(n - 1, -idx)]
  if (idx >= n) return arr[Math.max(0, 2 * n - 2 - idx)]
  return arr[idx]
}

/**
 * Extracts Whisper log-mel spectrogram features of shape [80, 800] (row-major flat Float32Array)
 * from 16 kHz mono audio truncated/left-padded to the trailing 8 seconds (128,000 samples).
 */
export function extractWhisperMel8s(audio16k: Float32Array): Float32Array {
  const { hann, twCos, twSin, dft25Cos, dft25Sin, cos16, sin16, melFilters } = getTables()

  const paddedAudio = new Float32Array(SMART_TURN_SAMPLES)
  if (audio16k.length >= SMART_TURN_SAMPLES) {
    paddedAudio.set(audio16k.subarray(audio16k.length - SMART_TURN_SAMPLES), 0)
  } else {
    paddedAudio.set(audio16k, SMART_TURN_SAMPLES - audio16k.length)
  }

  const padCenter = N_FFT / 2 // 200
  const logMel = new Float32Array(N_MELS * SMART_TURN_FRAMES)
  const power = new Float32Array(N_BINS)
  const windowed = new Float32Array(N_FFT)
  const fft16Re = new Float32Array(16)
  const fft16Im = new Float32Array(16)
  const midRe = new Float32Array(16 * 25)
  const midIm = new Float32Array(16 * 25)
  let globalMax = -Infinity

  for (let frameIdx = 0; frameIdx < SMART_TURN_FRAMES; frameIdx++) {
    const centerStart = frameIdx * HOP_LENGTH - padCenter
    let allZero = true
    for (let n = 0; n < N_FFT; n++) {
      const val = sampleReflect(paddedAudio, centerStart + n)
      if (val !== 0) allZero = false
      windowed[n] = val * hann[n]
    }

    if (allZero) {
      for (let m = 0; m < N_MELS; m++) {
        logMel[m * SMART_TURN_FRAMES + frameIdx] = -10.0
      }
      if (-10.0 > globalMax) globalMax = -10.0
      continue
    }

    // Mixed-radix 400 = 16 x 25 exact real-input FFT
    for (let n1 = 0; n1 < 25; n1++) {
      for (let j = 0; j < 16; j++) {
        fft16Re[j] = windowed[n1 + 25 * BIT_REV_16[j]]
        fft16Im[j] = 0
      }
      for (let size = 2; size <= 16; size <<= 1) {
        const half = size >> 1
        const step = 16 / size
        for (let i = 0; i < 16; i += size) {
          for (let j = 0; j < half; j++) {
            const wr = cos16[j * step]
            const wi = sin16[j * step]
            const i1 = i + j
            const i2 = i1 + half
            const tr = wr * fft16Re[i2] - wi * fft16Im[i2]
            const ti = wr * fft16Im[i2] + wi * fft16Re[i2]
            fft16Re[i2] = fft16Re[i1] - tr
            fft16Im[i2] = fft16Im[i1] - ti
            fft16Re[i1] += tr
            fft16Im[i1] += ti
          }
        }
      }
      for (let k1 = 0; k1 < 16; k1++) {
        const idx = k1 * 25 + n1
        const gr = fft16Re[k1]
        const gi = fft16Im[k1]
        const tr = twCos[idx]
        const ti = twSin[idx]
        midRe[idx] = gr * tr - gi * ti
        midIm[idx] = gr * ti + gi * tr
      }
    }

    for (let k = 0; k < N_BINS; k++) {
      const k1 = k & 15
      const k2 = k >> 4
      const mBase = k1 * 25
      const dBase = k2 * 25
      let re = 0
      let im = 0
      for (let n1 = 0; n1 < 25; n1++) {
        const mr = midRe[mBase + n1]
        const mi = midIm[mBase + n1]
        const cr = dft25Cos[dBase + n1]
        const ci = dft25Sin[dBase + n1]
        re += mr * cr - mi * ci
        im += mr * ci + mi * cr
      }
      power[k] = re * re + im * im
    }

    for (let m = 0; m < N_MELS; m++) {
      const melBase = m * N_BINS
      let energy = 0
      for (let k = 0; k < N_BINS; k++) {
        energy += melFilters[melBase + k] * power[k]
      }
      const lp = Math.log10(energy > 1e-10 ? energy : 1e-10)
      logMel[m * SMART_TURN_FRAMES + frameIdx] = lp
      if (lp > globalMax) globalMax = lp
    }
  }

  const floorVal = globalMax - 8.0
  for (let i = 0; i < logMel.length; i++) {
    const clamped = logMel[i] < floorVal ? floorVal : logMel[i]
    logMel[i] = (clamped + 4.0) / 4.0
  }

  return logMel
}
